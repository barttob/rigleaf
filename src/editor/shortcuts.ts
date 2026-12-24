/** Every keyboard and pointer-modifier shortcut the workspace implements, grouped for the help window. Keep this in
 * step with the handlers (main.ts, stage.ts, timeline-controls.ts, number-scrub.ts, context-menu.ts, panels.ts);
 * `Mod` renders as ⌘ on Apple platforms and Ctrl elsewhere. */
export interface Shortcut {
  /** Alternatives; each is a sequence of keys pressed together. */
  readonly keys: readonly (readonly string[])[];
  readonly action: string;
}
export interface ShortcutGroup {
  readonly title: string;
  /** Where the shortcut applies, when not everywhere. */
  readonly scope?: string;
  readonly shortcuts: readonly Shortcut[];
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  { title: 'General', shortcuts: [
    { keys: [['?']], action: 'Show keyboard shortcuts' },
    { keys: [['Mod', 'S']], action: 'Download project backup' },
    { keys: [['Mod', 'Z']], action: 'Undo' },
    { keys: [['Mod', 'Shift', 'Z'], ['Mod', 'Y']], action: 'Redo' },
    { keys: [['Esc']], action: 'Deselect, cancel the current drag, or close a dialog or menu' },
  ] },
  { title: 'Tools', shortcuts: [
    { keys: [['V']], action: 'Select / move' },
    { keys: [['H']], action: 'Pan' },
    { keys: [['R']], action: 'Rotate' },
    { keys: [['S']], action: 'Scale' },
    { keys: [['P']], action: 'Edit points' },
    { keys: [['B']], action: 'Draw bones' },
    { keys: [['W']], action: 'Paint weights' },
  ] },
  { title: 'Artwork and bones', shortcuts: [
    { keys: [['Mod', 'X']], action: 'Cut layers, or selected keys in the timeline' },
    { keys: [['Mod', 'C'], ['Mod', 'V']], action: 'Copy / paste layers, also between artboards, or selected keys in the timeline' },
    { keys: [['Mod', 'V']], action: 'Import copied SVG markup' },
    { keys: [['Mod', 'A']], action: 'Select all layers, or all keys in the timeline' },
    { keys: [['Mod', 'D']], action: 'Duplicate selection' },
    { keys: [['Delete'], ['Backspace']], action: 'Delete selection, or the selected bone and its descendants' },
    { keys: [['Mod', 'G']], action: 'Group' },
    { keys: [['Mod', 'Shift', 'G']], action: 'Ungroup' },
    { keys: [['Mod', ']']], action: 'Bring forward' },
    { keys: [['Mod', 'Shift', ']']], action: 'Bring to front' },
    { keys: [['Mod', '[']], action: 'Send backward' },
    { keys: [['Mod', 'Shift', '[']], action: 'Send to back' },
    { keys: [['F2']], action: 'Rename the selected layer or bone' },
  ] },
  { title: 'Canvas', shortcuts: [
    { keys: [['F']], action: 'Fit the artboard in view' },
    { keys: [['Shift', 'F']], action: 'Hide or restore side panels' },
    { keys: [['←', '→', '↑', '↓']], action: 'Nudge selection 1 unit' },
    { keys: [['Shift', '←', '→', '↑', '↓']], action: 'Nudge selection 10 units' },
    { keys: [['Shift', 'Drag']], action: 'Stretch a bone while dragging its tip in Pose or Animate' },
    { keys: [['Alt', 'Drag']], action: 'Pull a joint off its parent bone' },
    { keys: [['Space', 'Drag'], ['Middle-drag']], action: 'Pan' },
    { keys: [['Wheel']], action: 'Zoom at the pointer' },
    { keys: [['Two fingers']], action: 'Zoom and pan on a touchscreen' },
    { keys: [['Shift', 'Click'], ['Mod', 'Click']], action: 'Add to or remove from the selection' },
    { keys: [['Right-click'], ['Menu'], ['Shift', 'F10']], action: 'Context menu for the item under the pointer' },
  ] },
  { title: 'Points', scope: 'With the Points tool, in Setup', shortcuts: [
    { keys: [['Double-click']], action: 'Add a point on the outline, or switch a point between corner and smooth' },
    { keys: [['Shift', 'Click'], ['Mod', 'Click']], action: 'Add a point to or remove it from the selection' },
    { keys: [['Mod', 'A']], action: 'Select every point' },
    { keys: [['Alt', 'Drag']], action: 'Move one handle without its partner' },
    { keys: [['Delete'], ['Backspace']], action: 'Delete selected points' },
    { keys: [['Esc']], action: 'Deselect points, then leave the tool' },
  ] },
  { title: 'Animate', scope: 'On the canvas or timeline', shortcuts: [
    { keys: [['Space']], action: 'Play / pause' },
    { keys: [[','], ['.']], action: 'Previous / next frame' },
    { keys: [['Shift', ','], ['Shift', '.']], action: 'Back / forward 10 frames' },
    { keys: [['Home'], ['End']], action: 'Start / end of the clip' },
  ] },
  { title: 'Timeline', scope: 'With the timeline focused, in Animate', shortcuts: [
    { keys: [['←'], ['→']], action: 'Previous / next frame (Shift moves 10)' },
    { keys: [['Delete'], ['Backspace']], action: 'Delete selected keys' },
    { keys: [['Shift', 'Click'], ['Mod', 'Click']], action: 'Add a key to or remove it from the selection' },
    { keys: [['Drag']], action: 'Box-select keys on empty lanes (Shift adds)' },
    { keys: [['Alt', 'Drag']], action: 'Duplicate the dragged keys' },
    { keys: [['Mod', 'Wheel']], action: 'Zoom time at the pointer' },
    { keys: [['Esc']], action: 'Cancel a key, curve or box-select drag' },
  ] },
  { title: 'Layers and Skeleton lists', shortcuts: [
    { keys: [['↑', '↓']], action: 'Move between items' },
    { keys: [['Home'], ['End']], action: 'First / last item' },
    { keys: [['→']], action: 'Expand, then go to the first child' },
    { keys: [['←']], action: 'Collapse, then go to the parent' },
    { keys: [['Enter'], ['Space']], action: 'Select the focused item (in Animate, Space plays instead)' },
    { keys: [['Drag']], action: 'Reorder layers within their group, in Setup' },
  ] },
  { title: 'Number fields', shortcuts: [
    { keys: [['Drag ↕']], action: 'Scrub the value' },
    { keys: [['Shift', 'Drag ↕']], action: 'Scrub finely (×0.1)' },
    { keys: [['Mod', 'Drag ↕']], action: 'Scrub coarsely (×10)' },
    { keys: [['Enter']], action: 'Commit' },
    { keys: [['Esc']], action: 'Cancel a scrub' },
  ] },
  { title: 'Context menus', shortcuts: [
    { keys: [['↑', '↓'], ['Home'], ['End']], action: 'Move between items' },
    { keys: [['A–Z']], action: 'Jump to the next item starting with that letter' },
    { keys: [['→'], ['←']], action: 'Open / close a submenu' },
    { keys: [['Enter']], action: 'Run the item' },
  ] },
  { title: 'Panel dividers', shortcuts: [
    { keys: [['←'], ['→']], action: 'Resize the focused panel' },
    { keys: [['Home'], ['End']], action: 'Minimum / maximum size' },
  ] },
];

/** `Mod` → ⌘ on Apple platforms, Ctrl elsewhere. */
export function keyLabel(key: string, apple: boolean): string {
  return key === 'Mod' ? (apple ? '⌘' : 'Ctrl') : key === 'Alt' && apple ? '⌥' : key;
}
