import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as tick } from 'node:timers/promises';
import { IDENTITY } from '../src/math/affine.ts';
import { createAutosaveStorage, LocalAutosave } from '../src/project/autosave.ts';
import type { AutosaveRecord, AutosaveStatus, AutosaveStorage, RecentProject } from '../src/project/autosave.ts';
import { decodeProject, encodeProject } from '../src/project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../src/project/types.ts';
import type { ProjectFile } from '../src/project/types.ts';
import { EMPTY_RIG } from '../src/rig/authoring.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  // The project targets ES2023, before Promise.withResolvers.
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
class DeferredStorage implements AutosaveStorage {
  record: AutosaveRecord | null;
  readonly reads: Deferred<AutosaveRecord | null>[] = [];
  readonly writes: { readonly record: AutosaveRecord; readonly completion: Deferred<void> }[] = [];
  active = 0;
  maxActive = 0;
  closeCount = 0;

  constructor(record: AutosaveRecord | null = null) { this.record = record; }
  read(): Promise<AutosaveRecord | null> {
    const completion = deferred<AutosaveRecord | null>();
    this.reads.push(completion);
    this.begin();
    return completion.promise.finally(() => { this.active--; });
  }
  write(record: AutosaveRecord): Promise<void> {
    const copy = { ...record }, completion = deferred<void>();
    this.writes.push({ record: copy, completion });
    this.begin();
    return completion.promise.then(() => { this.record = { ...copy }; }).finally(() => { this.active--; });
  }
  list(): Promise<RecentProject[]> { return Promise.resolve([]); }
  load(_id: string): Promise<AutosaveRecord | null> { return Promise.resolve(null); }
  remove(): Promise<void> { return Promise.resolve(); }
  close(): void { this.closeCount++; }
  private begin(): void { this.active++; this.maxActive = Math.max(this.maxActive, this.active); }
}
function fixture(value: number): ProjectFile {
  const project: ProjectFile = {
    format: PROJECT_FORMAT, version: PROJECT_VERSION, name: `Checkpoint ${value}`, activeArtboardId: 'artboard-1', nextArtboard: 2,
    artboards: [{ id: 'artboard-1', name: 'Checkpoint',
    source: { filename: 'shape.svg', originalSource: '<svg><script>opaque()</script></svg>' },
    document: {
      scene: {
        width: 20, height: 10, viewBox: { minX: 0, minY: 0, width: 20, height: 10 },
        preserveAspectRatio: 'none', title: 'Checkpoint', description: '', clipPaths: [],
        root: {
          id: 'root', sourceId: null, name: 'Root', kind: 'group', children: [], transform: IDENTITY,
          opacity: 1, visible: true, locked: false, clipPath: null,
          paint: {
            fill: '#f80', stroke: null, fillRule: 'nonzero', fillOpacity: 1, strokeOpacity: 1,
            strokeWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 4, dashArray: [], dashOffset: 0,
          },
        },
      },
      rig: EMPTY_RIG, bindings: [], weightedBindings: [], clips: [],
      ids: { nextNode: 1, nextBone: 1, nextClip: 1, usedNodeIds: ['root'] },
    },
    editor: {
      mode: 'setup', selection: [], boneSelection: null, rigVisible: true, meshVisible: false,
      expanded: ['root'], camera: { x: value, y: -value, zoom: 1 },
      timeline: { clipId: null, seconds: 0, fps: 24, speed: 1, loop: true },
    },
    }],
  };
  return decodeProject(encodeProject(project));
}
function harness(context: TestContext, record: AutosaveRecord | null = null) {
  const storage = new DeferredStorage(record), statuses: AutosaveStatus[] = [];
  const autosave = new LocalAutosave(storage, status => statuses.push(status), 0);
  context.after(() => autosave.dispose());
  return { storage, statuses, autosave };
}
function value(record: AutosaveRecord | null): number {
  assert.ok(record);
  return decodeProject(record.source).artboards[0]!.editor.camera.x;
}

test('zero-delay debounce coalesces complete immutable snapshots and timestamps only the actual write', async context => {
  const { storage, statuses, autosave } = harness(context);
  let clock = 700;
  context.mock.method(Date, 'now', () => ++clock);
  autosave.schedule(fixture(1));
  autosave.schedule(fixture(2));
  autosave.schedule(fixture(3));
  assert.equal(storage.writes.length, 0);
  assert.equal(clock, 700);
  assert.equal(statuses.at(-1)?.state, 'pending');
  await tick(0);
  assert.equal(storage.writes.length, 1);
  assert.equal(value(storage.writes[0]!.record), 3);
  assert.equal(storage.writes[0]!.record.savedAt, 701);
  assert.equal(statuses.at(-1)?.state, 'saving');
  assert.equal(storage.record, null, 'starting a write is not transaction completion');
  const flushed = autosave.flush();
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  assert.equal(value(storage.record), 3);
  assert.deepEqual(statuses.at(-1), { state: 'saved', savedAt: 701 });
  assert.equal(clock, 701);
});

test('flush drains serial writes with only the latest in-flight replacement and no stale saved status', async context => {
  const { storage, statuses, autosave } = harness(context);
  let clock = 900;
  context.mock.method(Date, 'now', () => ++clock);
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  assert.equal(storage.writes.length, 1);
  autosave.schedule(fixture(2));
  autosave.schedule(fixture(3));
  assert.equal(statuses.at(-1)?.state, 'pending');
  assert.equal(autosave.flush(), flushed);
  await tick(0);
  assert.equal(storage.writes.length, 1);
  storage.writes[0]!.completion.resolve(undefined);
  await tick(0);
  assert.equal(storage.writes.length, 2);
  assert.equal(value(storage.writes[1]!.record), 3);
  assert.equal(storage.maxActive, 1);
  assert.equal(statuses.some(status => status.state === 'saved'), false);
  assert.equal(statuses.at(-1)?.state, 'saving');
  storage.writes[1]!.completion.resolve(undefined);
  await flushed;
  assert.equal(value(storage.record), 3);
  assert.deepEqual(statuses.filter(status => status.state === 'saved'), [{ state: 'saved', savedAt: 902 }]);
});

test('write rejection retains the prior record and latest dirty snapshot without automatic retry', async context => {
  const prior = { source: encodeProject(fixture(0)), savedAt: 10 };
  const { storage, statuses, autosave } = harness(context, prior);
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  autosave.schedule(fixture(2));
  const rejected = assert.rejects(flushed, /quota denied/);
  storage.writes[0]!.completion.reject(new Error('quota denied'));
  await rejected;
  assert.deepEqual(storage.record, prior);
  assert.equal(statuses.at(-1)?.state, 'error');
  assert.match(statuses.at(-1)?.message ?? '', /Save project/);
  await tick(0);
  await tick(0);
  assert.equal(storage.writes.length, 1, 'failure does not arm a retry timer');
  const retry = autosave.flush();
  await tick(0);
  assert.equal(storage.writes.length, 2);
  assert.equal(value(storage.writes[1]!.record), 2);
  assert.equal(statuses.at(-1)?.state, 'error', 'error advice stays visible until a successful write');
  storage.writes[1]!.completion.resolve(undefined);
  await retry;
  assert.equal(value(storage.record), 2);
  assert.equal(statuses.at(-1)?.state, 'saved');
});

test('strict encoding happens during flush and a new schedule can save after encoding failure', async context => {
  const { storage, statuses, autosave } = harness(context);
  let timestamps = 0;
  context.mock.method(Date, 'now', () => ++timestamps);
  assert.doesNotThrow(() => autosave.schedule({ ...fixture(1), name: '' }));
  await assert.rejects(autosave.flush(), /name/);
  assert.equal(storage.writes.length, 0);
  assert.equal(timestamps, 0, 'timestamp is captured after successful encoding');
  assert.equal(statuses.at(-1)?.state, 'error');
  await tick(0);
  autosave.schedule(fixture(4));
  await tick(0);
  assert.equal(storage.writes.length, 1);
  assert.equal(value(storage.writes[0]!.record), 4);
  const flushed = autosave.flush();
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  assert.equal(timestamps, 1);
  assert.equal(statuses.at(-1)?.state, 'saved');
});

test('startup recovery completes before a scheduled write and never announces an unwritten saved state', async context => {
  const prior = { source: encodeProject(fixture(1)), savedAt: 20 };
  const { storage, statuses, autosave } = harness(context, prior);
  const recovered = autosave.recover();
  autosave.schedule(fixture(2));
  const flushed = autosave.flush();
  await tick(0);
  assert.equal(storage.reads.length, 1);
  assert.equal(storage.writes.length, 0);
  storage.reads[0]!.resolve({ ...prior });
  assert.deepEqual(await recovered, prior);
  await tick(0);
  assert.equal(storage.writes.length, 1);
  assert.equal(storage.maxActive, 1);
  assert.equal(statuses.some(status => status.state === 'saved'), false);
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  assert.equal(value(storage.record), 2);
});

test('recovery prefers the named project and falls back to the latest checkpoint', async context => {
  const latest = { source: encodeProject(fixture(1)), savedAt: 20, id: 'other' }, own = { source: encodeProject(fixture(2)), savedAt: 10, id: 'own' };
  const { storage, autosave } = harness(context, latest);
  storage.load = id => Promise.resolve(id === 'own' ? own : null);
  assert.deepEqual(await autosave.recover('own'), own);
  assert.equal(storage.reads.length, 0);
  const missing = autosave.recover('deleted');
  await tick(0);
  storage.reads[0]!.resolve(latest);
  assert.deepEqual(await missing, latest);
});

test('recovery requested during a write waits for its transaction completion', async context => {
  const { storage, autosave } = harness(context);
  autosave.schedule(fixture(8));
  const flushed = autosave.flush();
  await tick(0);
  const recovered = autosave.recover();
  await tick(0);
  assert.equal(storage.reads.length, 0);
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  await tick(0);
  assert.equal(storage.reads.length, 1);
  assert.equal(storage.maxActive, 1);
  storage.reads[0]!.resolve(storage.record);
  assert.equal(value(await recovered), 8);
});

test('read errors rethrow with Save project advice and successful reads do not clear the error', async context => {
  const { storage, statuses, autosave } = harness(context);
  const recovered = autosave.recover();
  await tick(0);
  const rejected = assert.rejects(recovered, /read denied/);
  storage.reads[0]!.reject(new Error('read denied'));
  await rejected;
  assert.equal(statuses.at(-1)?.state, 'error');
  assert.match(statuses.at(-1)?.message ?? '', /Save project/);
  const count = statuses.length, nextRead = autosave.recover();
  await tick(0);
  storage.reads[1]!.resolve(null);
  assert.equal(await nextRead, null);
  await autosave.flush();
  assert.equal(statuses.length, count);
  autosave.schedule(fixture(5));
  const flushed = autosave.flush();
  await tick(0);
  assert.equal(statuses.length, count, 'pending and saving must not erase the recovery error');
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  assert.equal(statuses.at(-1)?.state, 'saved');
});

test('a late successful write cannot erase a newer parent capture or decode error', async context => {
  const { storage, statuses, autosave } = harness(context);
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  autosave.reportError(new Error('Invalid current project capture'));
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  assert.equal(statuses.at(-1)?.state, 'error');
  assert.match(statuses.at(-1)?.message ?? '', /Invalid current project capture.*Save project/);
  autosave.schedule(fixture(2));
  const next = autosave.flush();
  await tick(0);
  storage.writes[1]!.completion.resolve(undefined);
  await next;
  assert.equal(value(storage.record), 2);
  assert.equal(statuses.at(-1)?.state, 'saved');
});

test('dispose clears pending timers, closes once, and makes later calls inert', async context => {
  const { storage, statuses, autosave } = harness(context);
  autosave.schedule(fixture(1));
  const count = statuses.length;
  autosave.dispose();
  autosave.dispose();
  autosave.schedule(fixture(2));
  autosave.reportError(new Error('late error'));
  await autosave.flush();
  assert.equal(await autosave.recover(), null);
  await tick(0);
  assert.equal(storage.closeCount, 1);
  assert.equal(storage.writes.length, 0);
  assert.equal(storage.reads.length, 0);
  assert.equal(statuses.length, count);
});

test('dispose suppresses late write statuses and never starts the newer pending snapshot', async context => {
  const { storage, statuses, autosave } = harness(context);
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  autosave.schedule(fixture(2));
  const count = statuses.length;
  autosave.dispose();
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  await tick(0);
  assert.equal(storage.writes.length, 1);
  assert.equal(statuses.length, count);
  assert.equal(storage.closeCount, 1);
});

test('dispose during startup recovery never starts an already queued flush', async context => {
  const { storage, statuses, autosave } = harness(context);
  const recovered = autosave.recover();
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  const count = statuses.length;
  autosave.dispose();
  storage.reads[0]!.resolve({ source: encodeProject(fixture(2)), savedAt: 42 });
  assert.equal(await recovered, null);
  await flushed;
  assert.equal(storage.writes.length, 0);
  assert.equal(statuses.length, count);
});

test('blocked-origin IndexedDB property access never throws during construction and rejects operations actionably', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    get() { throw new DOMException('Origin is blocked', 'SecurityError'); },
  });
  try {
    let storage!: AutosaveStorage;
    assert.doesNotThrow(() => { storage = createAutosaveStorage(); });
    await assert.rejects(storage.read(), /IndexedDB access was denied.*Save project/);
    await assert.rejects(storage.write({ source: encodeProject(fixture(1)), savedAt: 1 }), /IndexedDB access was denied.*Save project/);
    storage.close();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});

test('flush includes the latest snapshot scheduled in a completion microtask', async context => {
  const storage = new DeferredStorage(), replacement = fixture(2);
  let scheduled = false;
  const autosave = new LocalAutosave(storage, status => {
    if (status.state === 'saved' && !scheduled) {
      scheduled = true;
      queueMicrotask(() => autosave.schedule(replacement));
    }
  }, 0);
  context.after(() => autosave.dispose());
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  let completed = false;
  void flushed.then(() => { completed = true; }, () => undefined);
  await tick(0);
  storage.writes[0]!.completion.resolve(undefined);
  await tick(0);
  assert.equal(storage.writes.length, 2);
  assert.equal(value(storage.writes[1]!.record), 2);
  assert.equal(completed, false);
  storage.writes[1]!.completion.resolve(undefined);
  await flushed;
  assert.equal(completed, true);
  assert.equal(value(storage.record), 2);
});

test('dispose suppresses late rejected writes without beginning the retained snapshot', async context => {
  const { storage, statuses, autosave } = harness(context);
  autosave.schedule(fixture(1));
  const flushed = autosave.flush();
  await tick(0);
  autosave.schedule(fixture(2));
  const count = statuses.length;
  autosave.dispose();
  const rejected = assert.rejects(flushed, /closed during write/);
  storage.writes[0]!.completion.reject(new Error('closed during write'));
  await rejected;
  await tick(0);
  assert.equal(storage.writes.length, 1);
  assert.equal(statuses.length, count);
});

test('autosave checkpoints retain every independent artboard and the active board without top-level aliases', async context => {
  const { storage, autosave } = harness(context);
  const original = fixture(7), board = original.artboards[0]!;
  const project: ProjectFile = {
    ...original, activeArtboardId: 'artboard-4', nextArtboard: 9,
    artboards: [board, {
      ...board, id: 'artboard-4', name: 'Alternate board',
      source: { filename: 'alternate.svg', originalSource: '<svg><!-- alternate --></svg>' },
      document: { ...board.document, scene: { ...board.document.scene, width: 75, height: 45, viewBox: { minX: -5, minY: 10, width: 75, height: 45 } } },
      editor: { ...board.editor, camera: { x: -18, y: 30, zoom: 2 } },
    }],
  };
  autosave.schedule(project);
  const flushed = autosave.flush();
  await tick(0);
  assert.equal(storage.writes.length, 1);
  const captured = decodeProject(storage.writes[0]!.record.source);
  assert.deepEqual(captured, project);
  assert.equal(captured.version, 2);
  assert.equal(captured.activeArtboardId, 'artboard-4');
  assert.equal(Object.hasOwn(captured, 'document'), false);
  storage.writes[0]!.completion.resolve(undefined);
  await flushed;
  const recovered = autosave.recover();
  await tick(0);
  storage.reads[0]!.resolve(storage.record);
  const checkpoint = await recovered;
  assert.ok(checkpoint);
  assert.deepEqual(decodeProject(checkpoint.source), project);
});
