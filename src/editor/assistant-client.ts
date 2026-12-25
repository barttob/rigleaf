import { describeArtboard } from '../ai/layers.ts';
import { activeBoard, grid, layerPictures, overlaySvg, poster, skeleton } from '../ai/pictures.ts';
import { ASSISTANT_PATH } from '../ai/protocol.ts';
import type { AssistantEvent, AssistantStatus } from '../ai/protocol.ts';
import type { ProjectFile } from '../project/types.ts';

/** Null when this page is not served by `npm run dev`, such as a static copy of the editor. */
export async function assistantStatus(signal: AbortSignal): Promise<AssistantStatus | null> {
  try {
    const response = await fetch(`${ASSISTANT_PATH}status`, { signal });
    return response.ok && response.headers.get('content-type')?.startsWith('application/json') ? await response.json() as AssistantStatus : null;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}
async function post(action: string, body: object, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(ASSISTANT_PATH + action, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal ?? null });
  if (response.ok) return response;
  const { message } = await response.json().catch(() => ({})) as { message?: string };
  throw new Error(message ?? `The assistant answered with HTTP ${response.status}`);
}
export async function sendLoginCode(body: object): Promise<void> { await post('login-code', body); }

/** Run a streamed request. Resolves on `done`; errors sent by the server reject. */
export async function assistantStream(action: 'run' | 'login', body: object, signal: AbortSignal, onEvent: (event: AssistantEvent) => void): Promise<void> {
  const response = await post(action, body, signal), reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) throw new Error('The connection to the local Rigleaf server was lost.');
    const lines = (rest + value).split('\n');
    rest = lines.pop()!;
    for (const line of lines) {
      const event = JSON.parse(line) as AssistantEvent;
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'done') return;
      onEvent(event);
    }
  }
}

const OVERVIEW_SIZE = 1100, CELL = 150, COLUMNS = 7, CAPTION = 18, MAX_SHAPES = 42;
async function draw(context: CanvasRenderingContext2D, svg: string, x: number, y: number, width: number, height: number): Promise<void> {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const scale = Math.min(width / image.naturalWidth, height / image.naturalHeight), w = image.naturalWidth * scale, h = image.naturalHeight * scale;
  context.drawImage(image, x + (width - w) / 2, y + (height - h) / 2, w, h);
}
function sheet(width: number, height: number): CanvasRenderingContext2D {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width)); canvas.height = Math.max(1, Math.round(height));
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#d8dde3'; context.fillRect(0, 0, canvas.width, canvas.height);
  return context;
}
const png = (context: CanvasRenderingContext2D): string => context.canvas.toDataURL('image/png').split(',')[1]!;

let latest: { readonly key: string; readonly images: readonly string[] } | null = null;
/** The drawing under a coordinate grid, then its shapes by name. The same pictures `npm run ai -- inspect` makes. */
export async function artworkPictures(project: ProjectFile): Promise<readonly string[]> {
  const board = activeBoard(project), { width, height } = board.document.scene;
  if (!board.document.scene.root.children.length) return [];
  const key = describeArtboard(board);
  if (latest?.key === key) return latest.images;
  const scale = OVERVIEW_SIZE / Math.max(width, height), overview = sheet(width * scale, height * scale);
  await draw(overview, poster(project), 0, 0, overview.canvas.width, overview.canvas.height);
  await draw(overview, overlaySvg(board, grid(board) + skeleton(board)), 0, 0, overview.canvas.width, overview.canvas.height);
  const cells = layerPictures(project, MAX_SHAPES), images = [png(overview)];
  if (cells.length > 1) {
    const shapes = sheet(Math.min(COLUMNS, cells.length) * CELL, Math.ceil(cells.length / COLUMNS) * (CELL + CAPTION));
    shapes.font = '12px sans-serif'; shapes.textBaseline = 'top';
    for (const [i, cell] of cells.entries()) {
      const x = i % COLUMNS * CELL, y = Math.floor(i / COLUMNS) * (CELL + CAPTION);
      await draw(shapes, cell.svg, x + 2, y + 2, CELL - 4, CELL - 4);
      shapes.fillStyle = '#111'; shapes.fillText(cell.label, x + 3, y + CELL, CELL - 6);
    }
    images.push(png(shapes));
  }
  latest = { key, images };
  return images;
}
