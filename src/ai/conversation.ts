import type { ProjectFile } from '../project/types.ts';
import { describeArtboard, message } from './layers.ts';
import { activeBoard } from './pictures.ts';

export interface Turn { readonly role: 'user' | 'assistant'; readonly text: string }
const MAX_INVENTORY = 120_000, MAX_SOURCE = 60_000, MAX_TURNS = 12, MAX_TURN = 20_000;
const clipped = (text: string, limit: number): string => text.length > limit ? `${text.slice(0, limit)}\n[shortened]` : text;

/** Everything the model needs for one answer. Nothing is remembered between requests, so any provider can continue a conversation.
 * `checks` are the warnings the user sees on changes that are not applied yet. */
export function buildPrompt(project: ProjectFile, turns: readonly Turn[], request: string, checks: readonly string[] = []): string {
  const board = activeBoard(project), { originalSource } = board.source;
  const parts = [`<artwork>\n${clipped(describeArtboard(board), MAX_INVENTORY)}\n</artwork>`];
  if (originalSource.length <= MAX_SOURCE) parts.push(`The SVG as it was imported. Later changes appear only in the list above.\n<original-svg>\n${originalSource}\n</original-svg>`);
  if (turns.length) parts.push(`<conversation>\n${turns.slice(-MAX_TURNS).map(turn => `${turn.role === 'user' ? 'User' : 'You'}: ${clipped(turn.text, MAX_TURN)}`).join('\n\n')}\n</conversation>`);
  if (checks.length) parts.push(`<checks>\n${checks.join('\n')}\n</checks>`);
  parts.push(`<request>\n${request}\n</request>`);
  return parts.join('\n\n');
}

export interface Reply {
  /** The text outside the change block. */
  readonly prose: string;
  /** Changes received completely so far. */
  readonly changes: readonly unknown[];
  /** The change block has started but not ended. */
  readonly open: boolean;
  readonly problem: string | null;
}
/** Read a reply that may still be arriving: prose with at most one ```json block holding an array of changes. */
export function parseReply(raw: string): Reply {
  const start = /(?:^|\n)[ \t]*```json[ \t]*(?:\r?\n|$)/i.exec(raw);
  // A fence that is only half there must not flash up as prose.
  if (!start) return { prose: raw.replace(/\n?[ \t]*`{1,3}[a-z]*$/i, '').trim(), changes: [], open: false, problem: null };
  const from = start.index + start[0].length, changes: unknown[] = [];
  let depth = 0, begin = -1, quoted = false, at = from, ended = false, problem: string | null = null;
  for (; at < raw.length && !ended; at++) {
    const char = raw[at]!;
    if (quoted) {
      if (char === '\\') at++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (char === '{' && depth === 1) begin = at;
      if (depth === 0 && char === '{') { problem = 'The change block must be an array: [ … ]'; break; }
      depth++;
    } else if (char === '}' || char === ']') {
      depth--;
      if (depth === 1 && begin >= 0) {
        try { changes.push(JSON.parse(raw.slice(begin, at + 1))); }
        catch (error) { problem ??= `Change ${changes.length + 1} is not valid JSON: ${message(error)}`; }
        begin = -1;
      } else if (depth === 0) ended = true;
    } else if (char === '`' && depth === 0) ended = true;
  }
  const close = raw.indexOf('```', ended ? at - 1 : raw.length), after = close < 0 ? '' : raw.slice(close + 3);
  return { prose: [raw.slice(0, start.index), after].map(part => part.trim()).filter(Boolean).join('\n\n'), changes, open: !ended && !problem, problem };
}
