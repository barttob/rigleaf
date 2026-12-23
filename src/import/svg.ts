import { IDENTITY, multiply } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import type { ClipShape, GradientCoordinate, ImportIssue, SceneClipPath, SceneLinearGradient, SceneNode, SvgImportResult, SvgScene } from '../scene/types.ts';
import { normalizeShape } from './shapes.ts';
import { parseLength, parseNumberList, parseTransform } from './transforms.ts';
import { DEFAULT_PRESENTATION, PAINT_PROPERTIES, readPresentation } from './paint.ts';
import type { Presentation } from './paint.ts';
import { isInertDeclaration, matchingRules, parseStylesheet } from './stylesheet.ts';
import type { StyleRule } from './stylesheet.ts';
import { expandReferences, isLocalReference } from './references.ts';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const INKSCAPE_NS = 'http://www.inkscape.org/namespaces/inkscape';
/** Design-tool bookkeeping: window state, node editing hints, original names. Never artwork. */
const EDITOR_NS: readonly (string|null)[] = [INKSCAPE_NS,'http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd','http://www.serif.com/',
  'http://www.bohemiancoding.com/sketch/ns','http://www.figma.com/figma/ns','http://ns.adobe.com/AdobeIllustrator/10.0/','http://vectornator.io'];
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
/** The fixed W3C public identifiers design tools write. They declare no entities and are removed before parsing. */
const STANDARD_DOCTYPE = /<!DOCTYPE\s+svg\s+PUBLIC\s+"-\/\/W3C\/\/DTD SVG [\w. ]+\/\/EN"\s+"https?:\/\/www\.w3\.org\/[\w./-]+"\s*>/;
const MAX_SOURCE = 2_000_000;
const MAX_ELEMENTS = 10_000;
const MAX_DEPTH = 64;
const SHAPE_ATTRIBUTES: Readonly<Record<string,readonly string[]>> = {
  path:['d'],rect:['x','y','width','height','rx','ry'],circle:['cx','cy','r'],ellipse:['cx','cy','rx','ry'],
  line:['x1','y1','x2','y2'],polygon:['points'],polyline:['points'],
};
const COMMON = Object.fromEntries(['id','transform','style',...PAINT_PROPERTIES].map(name => [name,true]));
// x and y position nested viewports only; on the outermost <svg> they have no effect.
const ROOT: Readonly<Record<string,true>> = {x:true,y:true,width:true,height:true,viewBox:true,preserveAspectRatio:true,version:true,baseProfile:true};
const NON_RENDERING: Readonly<Record<string,true>> = {title:true,desc:true,metadata:true,defs:true,clipPath:true,linearGradient:true,stop:true,style:true};
const GRADIENT_ATTRIBUTES = ['id','style','color','stop-color','stop-opacity','x1','y1','x2','y2','gradientUnits','gradientTransform'];
const STOP_ATTRIBUTES = ['id','style','color','offset','stop-color','stop-opacity'];
const STOP_PROPERTIES = ['color','stop-color','stop-opacity'];
/** Tag-specific attributes beyond the common presentation set. */
const EXTRA_ATTRIBUTES: Readonly<Record<string,readonly string[]>> = {
  ...SHAPE_ATTRIBUTES,clipPath:['clipPathUnits'],use:['x','y','width','height'],
};
const FEATURE_HELP: Readonly<Record<string,string>> = {
  linearGradient:'Use a unique safe local ID and direct static stops with solid stop-color/stop-opacity, coordinates, gradientUnits and gradientTransform only; href chains, spreadMethod and animation are not supported. Imported linear gradients support native display, rigid attachment, weighted deformation, the JSON player and baked SVG exports.',
  radialGradient:'Radial gradients cannot be imported yet. Replace this one with a linear gradient or a solid fill in the source, then import it again.',
  clipPath:'Use a static local clipPath containing only supported shape primitives or paths, without nested or chained clipping.',
  mask:'Remove the mask or explicitly convert its visible result to ordinary paths in the source.',
  filter:'Remove the filter or explicitly recreate its appearance using supported vector artwork.',
  image:'Replace embedded or linked images with supported vector paths. Raster conversion is not offered.',
  text:'Convert text to paths in the source before importing; fonts will not be fetched.',
  pattern:'Replace the pattern with supported paths or solid paint in the source.',
  use:'Reference one group or shape in the same file by its unique ID. Symbols, loops and other files are not supported; expand those into ordinary groups/paths in the source.',
  symbol:'Convert the symbol into an ordinary group in the source; symbols have their own viewport and cannot be imported.',
  style:'Use simple .class, #id or tag rules with static paint, clipping, opacity, display and visibility properties, or export with presentation attributes (in Illustrator: Styling → Presentation Attributes).',
  script:'Remove scripts; imported artwork cannot contain executable code.',
  foreignObject:'Replace foreignObject content with supported SVG paths in the source.',
  animate:'Remove source animation and import static artwork; clip authoring is a later step.',
  animateTransform:'Remove source animation and import static artwork; clip authoring is a later step.',
  animateMotion:'Remove source animation and import static artwork; clip authoring is a later step.',
  set:'Remove source animation and import static artwork.',
  svg:'Replace nested SVG viewports with ordinary groups and explicit transforms in the source.',
};

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function directText(element: Element, tag: string): string {
  return Array.from(element.children).find(child => child.localName === tag)?.textContent ?? '';
}

/** Browser-only XML boundary. Original markup stays inert text; no source DOM is returned or mounted.
 * Any unsupported/unsafe/invalid content blocks the entire scene. There is no implicit lossy fallback. */
export function importSvg(source: string): SvgImportResult {
  const report: ImportIssue[] = [];
  const issue = (code: string,location: string,text: string,suggestion: string,severity: 'error'|'info' = 'error') => {
    report.push({code,location,message:text,suggestion,severity});
  };
  const blocked = (): SvgImportResult => ({status:'blocked',originalSource:source,scene:null,report});
  if (source.length > MAX_SOURCE) {
    issue('resource-limit','/','SVG exceeds the 2,000,000-character import limit.','Reduce the source size before importing.');
    return blocked();
  }
  if (!source.trim()) {
    issue('empty-file','/','This file is empty.','Export the artwork from your drawing app again, then import the new file.');
    return blocked();
  }
  // Refuse DTD/entity declarations before XML parsing, including external entity resolution attempts.
  const markup = source.replace(STANDARD_DOCTYPE,'');
  if (/<!DOCTYPE|<!ENTITY/i.test(markup)) {
    issue('unsafe-xml','/','DTD and entity declarations are not allowed.','Remove the DTD/entity declarations and inline ordinary SVG content.');
    return blocked();
  }
  if (typeof DOMParser === 'undefined') throw new Error('importSvg requires a browser XML DOMParser');
  const doc = new DOMParser().parseFromString(markup,'image/svg+xml');
  if (doc.getElementsByTagName('parsererror').length || doc.documentElement?.localName === 'parsererror') {
    issue('invalid-xml','/','Source is not well-formed SVG XML.','Fix malformed tags, attributes, entities, or namespaces in the source.');
    return blocked();
  }
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || (root.namespaceURI !== null && root.namespaceURI !== SVG_NS)) {
    issue('invalid-root','/','The document root must be an SVG element in the SVG namespace (or an unnamespaced SVG fragment).','Use a standalone <svg xmlns="http://www.w3.org/2000/svg"> document.');
    return blocked();
  }
  const locations = new Map<Element,string>();
  const sourceIds = new Map<string,Element[]>();
  const clipElements: Element[] = [];
  const gradientElements: Element[] = [];
  const styleElements: Element[] = [];
  const useElements: Element[] = [];
  const editorElements: Element[] = [];
  let count = 0;
  let limited = false;
  const namespace = root.namespaceURI;
  /** `covered` content sits inside an element already reported as unsupported: only unsafe content is still reported. */
  function scan(node: Node,location: string,depth: number,covered = false): void {
    if (limited) return;
    if (node.nodeType === Node.PROCESSING_INSTRUCTION_NODE) {
      issue('unsupported-processing-instruction',location,'Processing instructions, including external stylesheets, are not supported.','Remove the instruction and use supported inline presentation attributes.');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_NODE) return;
    let nextLocation = location;
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element;
      if (++count > MAX_ELEMENTS || depth > MAX_DEPTH) {
        issue('resource-limit',location,'SVG exceeds 10,000 elements or 64 nested element levels.','Simplify the hierarchy or split the artwork before importing.');
        limited = true;
        return;
      }
      nextLocation = location;
      locations.set(element,nextLocation);
      const tag = element.localName;
      const sourceId = element.getAttribute('id');
      if (sourceId !== null) {
        const targets = sourceIds.get(sourceId);
        if (targets) targets.push(element);
        else sourceIds.set(sourceId,[element]);
      }
      if (EDITOR_NS.includes(element.namespaceURI)) { editorElements.push(element); covered = true; }
      if (tag === 'clipPath') clipElements.push(element);
      if (tag === 'linearGradient') gradientElements.push(element);
      if (tag === 'style') styleElements.push(element);
      if (tag === 'use') useElements.push(element);
      if (!covered && tag === 'stop' && element.parentElement?.localName !== 'linearGradient') {
        issue('invalid-gradient',location,'Stops must be direct children of a local linearGradient.',FEATURE_HELP.linearGradient!);
      }
      if (!covered && element.namespaceURI !== namespace) {
        issue('unsupported-namespace',location,'Foreign-namespace elements are not SVG artwork.','Replace foreign content with supported SVG groups or paths.');
      }
      const supported = element === root || tag === 'g' || tag === 'use' || Object.hasOwn(SHAPE_ATTRIBUTES,tag) || Object.hasOwn(NON_RENDERING,tag);
      const unsafe = tag === 'script' || tag === 'foreignObject';
      if (!supported && (!covered || unsafe)) {
        issue(unsafe ? 'unsafe-element' : 'unsupported-element',location,
          '<'+tag+'> is not supported.',Object.hasOwn(FEATURE_HELP,tag) ? FEATURE_HELP[tag]! : 'Convert this feature to supported static groups/paths in the source before importing.');
      }
      if (!supported) covered = true;
      for (const attr of Array.from(element.attributes)) {
        const name = attr.name;
        if (tag === 'use' && isLocalReference(attr)) {
          // Resolved against this document only, after the whole source has been scanned.
        } else if (/^on/i.test(attr.localName) || ['href','src','base'].includes(attr.localName.toLowerCase())) {
          issue('unsafe-attribute',location+'/@'+name,'Event handlers and resource/reference attributes are not allowed: '+name+'.',
            'Remove handlers and references; expand referenced artwork to self-contained supported paths.');
        } else if (covered) {
          // The enclosing unsupported element is the actionable problem.
        } else if (attr.namespaceURI === XMLNS_NS || name === 'xmlns') {
          // Namespace declarations identify syntax; they are never loaded as resources.
        } else if (EDITOR_NS.includes(attr.namespaceURI)) {
          // Editor labels, versions and node hints are inert metadata, identified by URI, not prefix.
        } else if (attr.namespaceURI === XML_NS && (attr.localName === 'space' || attr.localName === 'lang')) {
          // Affects text only, and text is never imported.
        } else if (attr.namespaceURI !== null) {
          issue('unsupported-attribute',location+'/@'+name,'Namespaced attribute '+name+' is not supported.','Remove the attribute or convert its visible effect to supported SVG properties.');
        } else if (!Object.hasOwn(COMMON,name) && tag !== 'linearGradient' && tag !== 'stop' && isInertDeclaration(name,attr.value.trim())) {
          // Presentation attribute without any effect on imported artwork.
        } else if (name === 'class') {
          // Matched against the document's own stylesheet rules below; otherwise inert.
        } else if (name === 'role' || name.startsWith('aria-') || name.startsWith('data-')) {
          issue('metadata-only',location+'/@'+name,'Non-rendering metadata '+name+' is retained only in originalSource.',
            'No action needed; this attribute does not affect how the artwork looks.','info');
        } else if (tag === 'style' ? name !== 'id' && !(name === 'type' && ['','text/css'].includes(attr.value.trim())) :
          tag === 'linearGradient' ? !GRADIENT_ATTRIBUTES.includes(name) :
          tag === 'stop' ? !STOP_ATTRIBUTES.includes(name) :
          !Object.hasOwn(COMMON,name) && !(element === root && Object.hasOwn(ROOT,name)) &&
          !(Object.hasOwn(EXTRA_ATTRIBUTES,tag) && EXTRA_ATTRIBUTES[tag]!.includes(name))) {
          issue('unsupported-attribute',location+'/@'+name,'Attribute '+name+' is not supported.',
            name === 'clip-path' || name === 'mask' || name === 'filter'
              ? 'Remove this effect or explicitly convert its visible result to ordinary paths in the source.'
              : 'Remove the attribute or convert its visible effect to supported SVG properties.');
        }
      }
      if (tag === 'metadata') {
        issue('metadata-only',location,'Non-rendering <metadata> content is retained only in originalSource.',
          'No action needed; metadata does not affect how the artwork looks.','info');
        covered = true;
      }
    }
    let elementIndex = 0;
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        elementIndex++;
        scan(child,nextLocation+'/'+(child as Element).localName+'['+elementIndex+']',depth+1,covered);
      } else if (child.nodeType === Node.PROCESSING_INSTRUCTION_NODE) scan(child,nextLocation+'/processing-instruction()',depth,covered);
    }
  }
  scan(doc,'',0);
  if (limited) return blocked();
  for (const element of editorElements) element.remove();
  const styleRules: StyleRule[] = [];
  for (const element of styleElements) {
    try { parseStylesheet(element.textContent ?? '',locations.get(element)!,styleRules); }
    catch (error) { issue('unsupported-css',locations.get(element)!,message(error)+'.',FEATURE_HELP.style!); }
  }
  // A <use> pointing outside this document is already reported as unsafe and never expanded.
  const uses = useElements.filter(element => Array.from(element.attributes).every(attr => attr.localName !== 'href' || isLocalReference(attr)));
  const useNames = expandReferences({uses,sourceIds,locations,count,maxElements:MAX_ELEMENTS,maxDepth:MAX_DEPTH,
    isShape:tag => Object.hasOwn(SHAPE_ATTRIBUTES,tag),
    onError:(element,error) => issue('invalid-use-reference',locations.get(element)!,message(error)+'.',FEATURE_HELP.use!)});
  const reportedRules = new Set<StyleRule['declarations'][number]>();
  // XML createElement does not produce an HTMLElement/CSS declaration; use an inert HTML element instead.
  const htmlColorStyle = document.createElement('span').style;
  let nextId = 0;
  function declarations(element: Element): Record<string,string> {
    const result: Record<string,string> = Object.create(null) as Record<string,string>;
    const properties: readonly string[] = element.localName === 'linearGradient' || element.localName === 'stop'
      ? STOP_PROPERTIES : PAINT_PROPERTIES;
    for (const name of properties) {
      const value = element.getAttribute(name);
      if (value !== null) result[name] = value;
    }
    // Cascade: presentation attributes < stylesheet rules by specificity < inline style; `!important` wins per layer.
    const important: Record<string,boolean> = Object.create(null) as Record<string,boolean>;
    for (const rule of matchingRules(styleRules,element,useNames.has(element) ? 'use' : element.localName)) {
      for (const declaration of rule.declarations) {
        const {property} = declaration;
        if (properties.includes(property)) {
          if (!declaration.important && important[property]) continue;
          result[property] = declaration.value;
          important[property] = declaration.important;
        } else if (!isInertDeclaration(property,declaration.value) && !STOP_PROPERTIES.includes(property) &&
          !(PAINT_PROPERTIES as readonly string[]).includes(property) && !reportedRules.has(declaration)) {
          reportedRules.add(declaration);
          issue('unsupported-css',rule.location,'Stylesheet property '+property+' is not supported (used by '+locations.get(element)!+').',FEATURE_HELP.style!);
        }
      }
    }
    const style = element.getAttribute('style');
    if (style !== null) {
      const location = locations.get(element)!+'/@style';
      if (/[\\@]|\/\*|\*\//.test(style)) {
        issue('unsupported-css',location,'CSS escapes, comments, and at-rules are not supported in inline styles.','Rewrite the style as plain supported property/value declarations.');
      } else {
        for (const declaration of style.split(';')) {
          if (!declaration.trim()) continue;
          const colon = declaration.indexOf(':');
          const property = declaration.slice(0,colon).trim().toLowerCase();
          const priority = /\s*!important\s*$/i.test(declaration.slice(colon+1));
          const value = declaration.slice(colon+1).trim().replace(/\s*!important\s*$/i,'').trim();
          if (colon > 0 && value && !properties.includes(property) && isInertDeclaration(property,value)) continue;
          if (colon < 1 || !value || !properties.includes(property)) {
            issue('unsupported-css',location,'Unsupported or malformed inline declaration: '+declaration.trim()+'.',
              'Use only supported static paint, clipping, opacity, display, visibility or gradient stop properties.');
          } else if (priority || !important[property]) {
            result[property] = value;
            important[property] = priority;
          }
        }
      }
    }
    return result;
  }
  const presentations = new Map<Element,Presentation>();
  const declared = new Map<Element,Record<string,string>>();
  function collectPresentations(element: Element,parent: Presentation): void {
    let presentation = parent;
    try {
      const values = declarations(element);
      declared.set(element,values);
      presentation = readPresentation(values,parent,htmlColorStyle);
      presentations.set(element,presentation);
    } catch (error) {
      issue('invalid-value',locations.get(element)!,message(error),'Correct this element’s supported presentation values in the source.');
    }
    for (const child of Array.from(element.children)) collectPresentations(child,presentation);
  }
  collectPresentations(root,DEFAULT_PRESENTATION);
  const clipPaths: SceneClipPath[] = [];
  const normalizedClips = new Map<Element,string>();
  function shapeCommands(element: Element) {
    const attrs: Record<string,string> = Object.create(null) as Record<string,string>;
    for (const name of SHAPE_ATTRIBUTES[element.localName]!) {
      const value = element.getAttribute(name);
      if (value !== null) attrs[name] = value;
    }
    return normalizeShape(element.localName,attrs);
  }
  function localTransform(element: Element): Affine {
    const transform = parseTransform(element.getAttribute('transform') ?? '');
    if (!transform.every(Number.isFinite)) throw new Error('Transform exceeds numeric range');
    return transform;
  }
  // Definitions are normalized first: artwork may refer forward to any local definition.
  for (const element of clipElements) {
    try {
      const sourceId = element.getAttribute('id');
      if (!sourceId) throw new Error('clipPath definitions require a nonempty id');
      const presentation = presentations.get(element);
      if (!presentation) continue;
      if (presentation.clipPath !== null) throw new Error('Nested or chained clip paths are not supported');
      const rawUnits = element.getAttribute('clipPathUnits') ?? 'userSpaceOnUse';
      if (rawUnits !== 'userSpaceOnUse' && rawUnits !== 'objectBoundingBox') throw new Error('Invalid clipPathUnits');
      const shapes: ClipShape[] = [];
      for (const child of Array.from(element.children)) {
        if (child.localName === 'title' || child.localName === 'desc') continue;
        if (!Object.hasOwn(SHAPE_ATTRIBUTES,child.localName)) throw new Error('clipPath children must be supported shape primitives or paths; nested groups and references are not supported');
        if (child.children.length) throw new Error('Clip geometry cannot contain nested elements');
        const childPresentation = presentations.get(child);
        if (!childPresentation) continue;
        if (childPresentation.clipPath !== null) throw new Error('Nested or chained clip paths are not supported');
        shapes.push({transform:localTransform(child),commands:shapeCommands(child),clipRule:childPresentation.clipRule,
          visible:childPresentation.display && childPresentation.visibility});
      }
      const id = 'clip-'+clipPaths.length;
      clipPaths.push({id,sourceId,units:rawUnits,display:presentation.display,transform:localTransform(element),shapes});
      normalizedClips.set(element,id);
    } catch (error) {
      issue('invalid-clip-path',locations.get(element)!,message(error),FEATURE_HELP.clipPath!);
    }
  }
  let viewport: Viewport;
  try { viewport = readViewport(root); }
  catch (error) {
    issue('invalid-viewport',locations.get(root)!,message(error),'Use positive absolute width/height, a four-number viewBox with positive size, and a valid preserveAspectRatio. Relative sizes such as 100% or 1em need a viewBox.');
    return blocked();
  }
  const linearGradients: SceneLinearGradient[] = [];
  const normalizedGradients = new Map<Element,string>();
  function scalar(raw: string): number {
    const values = parseNumberList(raw);
    if (values.length !== 1) throw new Error('Expected one finite gradient number');
    return values[0]!;
  }
  function coordinate(raw: string, units: SceneLinearGradient['units'], extent: number): GradientCoordinate {
    const value = raw.trim();
    if (value.endsWith('%')) {
      const percent = scalar(value.slice(0,-1));
      // Resolve viewport-relative percentages before the root viewBox mapping becomes a group.
      return units === 'userSpaceOnUse' ? {value:percent*extent/100,unit:'number'} : {value:percent,unit:'percent'};
    }
    return {value:units === 'objectBoundingBox' ? scalar(value) : parseLength(value),unit:'number'};
  }
  function stopProperty(element: Element, name: string, fallback: string): string {
    const raw = declared.get(element)?.[name]?.trim();
    // stop-color/stop-opacity are not inherited unless the child explicitly requests it.
    if (raw === undefined) return fallback;
    if (raw !== 'inherit') return raw;
    return element.parentElement ? stopProperty(element.parentElement,name,fallback) : fallback;
  }
  for (const element of gradientElements) {
    try {
      const sourceId = element.getAttribute('id') ?? '';
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(sourceId) || ['__proto__','prototype','constructor'].includes(sourceId) ||
        sourceIds.get(sourceId)?.length !== 1) throw new Error('linearGradient requires a unique safe local ID (letters, digits, _, ., :, -; starting with a letter or _)');
      const units = element.getAttribute('gradientUnits') ?? 'objectBoundingBox';
      if (units !== 'objectBoundingBox' && units !== 'userSpaceOnUse') throw new Error('gradientUnits must be objectBoundingBox or userSpaceOnUse');
      const transform = parseTransform(element.getAttribute('gradientTransform') ?? '');
      if (!transform.every(Number.isFinite)) throw new Error('Gradient transform exceeds numeric range');
      let previous = 0;
      const stops: SceneLinearGradient['stops'][number][] = [];
      for (const child of Array.from(element.children)) {
        if (child.localName === 'title' || child.localName === 'desc') continue;
        if (child.localName !== 'stop' || child.children.length) throw new Error('linearGradient accepts direct static stop elements only');
        const rawOffset = child.getAttribute('offset') ?? '0';
        const offset = Math.max(previous,Math.min(1,Math.max(0,rawOffset.trim().endsWith('%') ? scalar(rawOffset.trim().slice(0,-1))/100 : scalar(rawOffset))));
        previous = offset;
        const rawColor = stopProperty(child,'stop-color','black');
        const presentation = presentations.get(child);
        if (!presentation || /^url\(/i.test(rawColor) || rawColor === 'none') throw new Error('Gradient stops require solid colors, not paint servers');
        const color = readPresentation({fill:rawColor},presentation,htmlColorStyle).paint.fill;
        if (color === null) throw new Error('Gradient stops require solid colors');
        const rawOpacity = stopProperty(child,'stop-opacity','1');
        const opacity = Math.min(1,Math.max(0,rawOpacity.endsWith('%') ? scalar(rawOpacity.slice(0,-1))/100 : scalar(rawOpacity)));
        stops.push({offset,color,opacity});
      }
      if (!stops.length) throw new Error('linearGradient requires at least one static stop');
      const id = 'gradient-'+linearGradients.length;
      linearGradients.push({id,sourceId,units,transform,
        x1:coordinate(element.getAttribute('x1') ?? '0%',units,viewport.viewBox.width),y1:coordinate(element.getAttribute('y1') ?? '0%',units,viewport.viewBox.height),
        x2:coordinate(element.getAttribute('x2') ?? '100%',units,viewport.viewBox.width),y2:coordinate(element.getAttribute('y2') ?? '0%',units,viewport.viewBox.height),stops});
      normalizedGradients.set(element,id);
    } catch (error) {
      issue('invalid-gradient',locations.get(element)!,message(error),FEATURE_HELP.linearGradient!);
    }
  }
  function resolvePaint(value: string | null): string | null {
    if (value === null || !value.startsWith('url(')) return value;
    const sourceId = value.slice(5,-1), targets = sourceIds.get(sourceId);
    const id = targets?.length === 1 ? normalizedGradients.get(targets[0]!) : undefined;
    // The definition itself is already reported; repeating it for every user of the gradient hides the cause.
    if (id === undefined && targets?.length === 1 && ['linearGradient','radialGradient','pattern'].includes(targets[0]!.localName)) return null;
    if (id === undefined) throw new Error('Paint reference #'+sourceId+' must identify exactly one supported local linearGradient');
    return 'url(#'+id+')';
  }
  for (const [element,presentation] of presentations) {
    try {
      presentations.set(element,{...presentation,paint:{...presentation.paint,
        fill:resolvePaint(presentation.paint.fill),stroke:resolvePaint(presentation.paint.stroke)}});
    } catch (error) {
      issue('invalid-paint-reference',locations.get(element)!,message(error),FEATURE_HELP.linearGradient!);
    }
  }
  function resolveClip(sourceId: string | null): string | null {
    if (sourceId === null) return null;
    const targets = sourceIds.get(sourceId);
    if (!targets || targets.length !== 1) throw new Error('clip-path reference #'+sourceId+' must identify exactly one local clipPath definition');
    const id = normalizedClips.get(targets[0]!);
    if (id === undefined) throw new Error('clip-path reference #'+sourceId+' does not identify a supported local clipPath definition');
    return id;
  }
  const resolvedClips = new Map<Element,string | null>();
  for (const [element,presentation] of presentations) {
    try { resolvedClips.set(element,resolveClip(presentation.clipPath)); }
    catch (error) {
      issue('invalid-clip-reference',locations.get(element)!,message(error),'Use a unique local clipPath ID without external references, nested clips, or clip chaining.');
    }
  }
  function normalize(element: Element,viewportTransform = IDENTITY): SceneNode | null {
    const tag = element.localName;
    if (Object.hasOwn(NON_RENDERING,tag) || (element !== root && tag !== 'g' && !Object.hasOwn(SHAPE_ATTRIBUTES,tag))) return null;
    const location = locations.get(element)!;
    try {
      const presentation = presentations.get(element);
      if (!presentation) return null;
      const transform = multiply(parseTransform(element.getAttribute('transform') ?? ''),viewportTransform);
      if (!transform.every(Number.isFinite)) throw new Error('Transform exceeds numeric range');
      const sourceId = element.getAttribute('id');
      const base = {id:'node-'+nextId++,sourceId,name:element.getAttribute('aria-label') ?? (directText(element,'title') ||
        element.getAttributeNS(INKSCAPE_NS,'label') || sourceId || useNames.get(element) || tag),
        transform,opacity:presentation.opacity,visible:presentation.display,locked:false,paint:presentation.paint,clipPath:resolvedClips.get(element) ?? null};
      if (element === root || tag === 'g') {
        const children: SceneNode[] = [];
        for (const child of Array.from(element.children)) {
          const normalized = normalize(child);
          if (normalized) children.push(normalized);
        }
        return {...base,kind:'group',children};
      }
      return {...base,kind:'path',sourceKind:tag,visible:presentation.display && presentation.visibility,
        ...(presentation.display && !presentation.visibility ? {keepBoundsWhenHidden:true} : {}),commands:shapeCommands(element)};
    } catch (error) {
      issue('invalid-value',location,message(error),'Correct this element’s geometry, transform, or supported presentation values in the source.');
      return null;
    }
  }
  const normalized = normalize(root,viewport.transform);
  if (!normalized || normalized.kind !== 'group' || report.some(item => item.severity === 'error')) return blocked();
  const scene: SvgScene = {width:viewport.width,height:viewport.height,viewBox:viewport.viewBox,
    preserveAspectRatio:viewport.preserveAspectRatio,root:normalized,clipPaths,...(linearGradients.length ? {linearGradients} : {}),
    title:directText(root,'title'),description:directText(root,'desc')};
  return {status:'ready',originalSource:source,scene,report};
}

interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly viewBox: SvgScene['viewBox'];
  readonly preserveAspectRatio: string;
  readonly transform: Affine;
}
function readViewport(root: Element): Viewport {
  const rawBox = root.getAttribute('viewBox');
  const box = rawBox === null ? null : parseNumberList(rawBox);
  if (box && (box.length !== 4 || box[2]! <= 0 || box[3]! <= 0)) throw new Error('viewBox needs four finite numbers and positive width/height');
  const rawWidth = root.getAttribute('width'),rawHeight = root.getAttribute('height');
  // Browser intrinsic sizing: a single declared dimension plus a viewBox keeps the viewBox aspect ratio;
  // without a viewBox the missing dimension falls back to the 300x150 replaced-element default.
  // Sizes relative to the page or text (100%, 1em) say nothing about the artwork; the viewBox does.
  const relative = (raw: string) => box !== null && /^\s*(?:auto|\+?(?:\d+\.?\d*|\.\d+)(?:%|r?em|ex|ch|vw|vh|vmin|vmax))\s*$/i.test(raw);
  const declaredWidth = rawWidth === null || relative(rawWidth) ? null : parseLength(rawWidth);
  const declaredHeight = rawHeight === null || relative(rawHeight) ? null : parseLength(rawHeight);
  const width = declaredWidth ?? (box ? declaredHeight === null ? box[2]! : declaredHeight*box[2]!/box[3]! : 300);
  const height = declaredHeight ?? (box ? declaredWidth === null ? box[3]! : declaredWidth*box[3]!/box[2]! : 150);
  if (width <= 0 || height <= 0) throw new Error('Viewport dimensions must be positive');
  const viewBox = {minX:box?.[0] ?? 0,minY:box?.[1] ?? 0,width:box?.[2] ?? width,height:box?.[3] ?? height};
  const rawAspect = root.getAttribute('preserveAspectRatio')?.trim() || 'xMidYMid meet';
  const aspect = /^(none|x(?:Min|Mid|Max)Y(?:Min|Mid|Max))(?:\s+(meet|slice))?$/.exec(rawAspect);
  if (!aspect) throw new Error('Invalid preserveAspectRatio');
  const align = aspect[1]!,mode = aspect[2] ?? 'meet';
  let sx = width/viewBox.width,sy = height/viewBox.height,dx = 0,dy = 0;
  if (align !== 'none') {
    sx = sy = mode === 'slice' ? Math.max(sx,sy) : Math.min(sx,sy);
    dx = (width-viewBox.width*sx)*(align.startsWith('xMin') ? 0 : align.startsWith('xMid') ? 0.5 : 1);
    dy = (height-viewBox.height*sy)*(align.endsWith('YMin') ? 0 : align.endsWith('YMid') ? 0.5 : 1);
  }
  const transform: Affine = [sx,0,0,sy,dx-viewBox.minX*sx,dy-viewBox.minY*sy];
  if (!transform.every(Number.isFinite)) throw new Error('Viewport transform exceeds numeric range');
  return {width,height,viewBox,preserveAspectRatio:align === 'none' ? 'none' : align+' '+mode,transform};
}
