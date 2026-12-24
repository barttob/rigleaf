import type { PathNode } from '../scene/types.ts';
import type { ArtworkDocument } from './document.ts';
import type { TimelineControls } from './timeline-controls.ts';

/** Animate sliders for the selected path's shape keys. They edit the timeline's own channels, so keys, drafts and undo
 * work the same as typing a value there. */
export class ShapeControls {
  private readonly getDocument: () => ArtworkDocument | null;
  private readonly timeline: TimelineControls;
  private sliders: readonly { readonly nodeId: string; readonly shapeId: string; readonly input: HTMLInputElement; readonly output: HTMLOutputElement }[] = [];

  constructor(getDocument: () => ArtworkDocument | null, timeline: TimelineControls) { this.getDocument = getDocument; this.timeline = timeline; }

  private node(): PathNode | null {
    const doc = this.getDocument(), node = doc?.animating && doc.selection.length === 1 ? doc.nodes.get(doc.selection[0]!) : undefined;
    return node?.kind === 'path' && node.shapes ? node : null;
  }

  inspector(): readonly HTMLElement[] {
    const node = this.node(), held = document.activeElement?.id;
    this.sliders = [];
    if (!node) return [];
    const section = document.createElement('section'), heading = document.createElement('h3');
    section.className = 'inspector-section shape-keys'; section.id = 'shape-weights'; heading.textContent = 'Shape keys'; section.append(heading);
    this.sliders = node.shapes!.map(shape => {
      const row = document.createElement('label'), name = document.createElement('span'), input = document.createElement('input'), output = document.createElement('output');
      row.className = 'shape-weight'; name.textContent = name.title = shape.name;
      input.type = 'range'; input.id = `shape-weight-${shape.id}`; input.min = '0'; input.max = '1'; input.step = '0.01'; input.setAttribute('aria-label', shape.name);
      const send = (finish: boolean): void => this.timeline.editChannel(`shape:${shape.id}`, input.valueAsNumber, finish);
      input.addEventListener('input', () => send(false));
      input.addEventListener('change', () => send(true));
      row.append(name, input, output); section.append(row);
      return { nodeId: node.id, shapeId: shape.id, input, output };
    });
    this.sync();
    // Keying rebuilds the inspector; the arrow keys should keep moving the same slider.
    if (held?.startsWith('shape-weight-')) queueMicrotask(() => document.getElementById(held)?.focus({ preventScroll: true }));
    return [section];
  }

  /** Follow the playhead. */
  sync(): void {
    for (const { nodeId, shapeId, input, output } of this.sliders) {
      const value = this.getDocument()?.nodes.has(nodeId) ? this.timeline.channelValue(nodeId, `shape:${shapeId}`) : 0;
      if (input.valueAsNumber !== value) input.value = String(value);
      output.value = `${Math.round(value * 100)}%`;
    }
  }
}
