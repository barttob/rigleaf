import { encodeProject, MAX_PROJECT_BYTES, MAX_PROJECT_CHARACTERS } from './codec.ts';
import type { ProjectFile } from './types.ts';

export interface AutosaveRecord {
  readonly source: string;
  readonly savedAt: number;
  /** Local project identity; records with an id are also kept in the recent-projects library. */
  readonly id?: string;
  readonly name?: string;
  /** Identifies the authored content. Saves that only change the view (selection, zoom, open panels) keep it. */
  readonly content?: string;
}
export interface RecentProject {
  readonly id: string;
  readonly name: string;
  readonly savedAt: number;
  readonly content?: string;
}
/** Another tab saved different content for this project, or deleted it. Retrying cannot help; the user must choose. */
export class ProjectConflict extends Error {
  constructor() {
    super('This project was changed or deleted in another tab, so autosave has stopped here. Keep your version as a separate project, or reload to open the other one.');
  }
}
export interface AutosaveStorage {
  read(): Promise<AutosaveRecord | null>;
  write(record: AutosaveRecord): Promise<void>;
  /** Most recent first. A corrupt index reads as empty instead of blocking autosave. */
  list(): Promise<RecentProject[]>;
  load(id: string): Promise<AutosaveRecord | null>;
  /** Deletes a library project and its index entry; also clears the reload checkpoint when it is that project. */
  remove(id: string): Promise<void>;
  close(): void;
}
export type AutosaveStatus = {
  state: 'idle' | 'pending' | 'saving' | 'saved' | 'error';
  savedAt?: number;
  message?: string;
  conflict?: boolean;
};

const DATABASE = 'rigleaf-local-project';
const STORE = 'checkpoints';
const KEY = 'latest';
const RECENT = 'recent';
const PROJECTS = 'projects';
export const MAX_RECENT_PROJECTS = 12;
const MAX_ID_LENGTH = 100;
const MAX_NAME_LENGTH = 1000;
const SAVE_ADVICE = 'Use Save project to download a project file.';

function message(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  return detail.includes('Save project') ? detail : `${detail} ${SAVE_ADVICE}`;
}
function failure(context: string, error?: unknown): Error {
  return new Error(message(error === undefined ? context : `${context}: ${error instanceof Error ? error.message : String(error)}`));
}
function checkpoint(value: unknown): AutosaveRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw failure('Local checkpoint envelope is corrupt; the stored data was left intact.');
  }
  const { source, savedAt, id, name, content } = value as Partial<AutosaveRecord>;
  if (typeof source !== 'string' || typeof savedAt !== 'number' || !Number.isFinite(savedAt)
    || (id !== undefined && (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH))
    || (name !== undefined && (typeof name !== 'string' || name.length > MAX_NAME_LENGTH))
    || (content !== undefined && (typeof content !== 'string' || content.length > MAX_ID_LENGTH))) {
    throw failure('Local checkpoint envelope is corrupt; the stored data was left intact.');
  }
  if (source.length > MAX_PROJECT_CHARACTERS) {
    throw failure(`Local checkpoint exceeds the ${MAX_PROJECT_CHARACTERS}-character project limit; the stored data was left intact.`);
  }
  // Match the codec's UTF-8 count without allocating a second copy of the source.
  let bytes = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code < 0x80) bytes++;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < source.length && source.charCodeAt(i + 1) >= 0xdc00 && source.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
    if (bytes > MAX_PROJECT_BYTES) {
      throw failure(`Local checkpoint exceeds the ${MAX_PROJECT_BYTES}-byte project limit; the stored data was left intact.`);
    }
  }
  return { source, savedAt, ...(id === undefined ? {} : { id }), ...(name === undefined ? {} : { name }), ...(content === undefined ? {} : { content }) };
}
function recentList(value: unknown): RecentProject[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is RecentProject => entry !== null && typeof entry === 'object'
    && typeof entry.id === 'string' && entry.id.length > 0 && entry.id.length <= MAX_ID_LENGTH
    && typeof entry.name === 'string' && entry.name.length <= MAX_NAME_LENGTH
    && typeof entry.savedAt === 'number' && Number.isFinite(entry.savedAt))
    .slice(0, MAX_RECENT_PROJECTS).map(({ id, name, savedAt, content }) => ({ id, name, savedAt, ...(typeof content === 'string' ? { content } : {}) }));
}

/** A successful write means browser transaction completion, not guaranteed durable disk storage. */
export function createAutosaveStorage(factory?: IDBFactory): AutosaveStorage {
  let database: IDBDatabase | null = null;
  let opening: Promise<IDBDatabase> | null = null;
  let rejectOpening: ((error: Error) => void) | null = null;
  let unavailable: Error | null = null;
  let closed = false;
  const active = new Map<IDBTransaction, (error: Error) => void>();
  // The recent index and project are written together. Compare its revision inside
  // that same transaction so a stale tab cannot overwrite a newer copy.
  const revisions = new Map<string, { readonly savedAt: number; readonly content: string | undefined }>();
  const remember = (value: unknown): AutosaveRecord | null => {
    if (value === undefined) return null;
    const record = checkpoint(value);
    if (record.id) revisions.set(record.id, { savedAt: record.savedAt, content: record.content });
    return record;
  };

  const invalidate = (error: Error): void => {
    unavailable = error;
    rejectOpening?.(error);
    database?.close();
    database = null;
    for (const cancel of active.values()) cancel(error);
  };
  const connect = (): Promise<IDBDatabase> => {
    if (unavailable) return Promise.reject(unavailable);
    if (opening) return opening;
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        unavailable = error;
        rejectOpening = null;
        reject(error);
      };
      rejectOpening = fail;
      // Some blocked origins throw even when reading the indexedDB property.
      let availableFactory = factory;
      try { availableFactory ??= globalThis.indexedDB; }
      catch (error) { fail(failure('IndexedDB access was denied; local checkpoints are disabled', error)); return; }
      if (!availableFactory) {
        fail(failure('IndexedDB is unavailable in this browser; local checkpoints are disabled.'));
        return;
      }
      let request: IDBOpenDBRequest;
      try { request = availableFactory.open(DATABASE, 2); }
      catch (error) { fail(failure('Could not open the local checkpoint database', error)); return; }
      request.onblocked = () => fail(failure('Local checkpoint database opening is blocked. Close other Rigleaf tabs and reload this tab.'));
      request.onerror = () => fail(failure('Could not open the local checkpoint database', request.error));
      request.onupgradeneeded = () => {
        if (settled || closed) { request.transaction?.abort(); return; }
        try {
          for (const name of [STORE, PROJECTS]) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
        } catch (error) {
          fail(failure('Could not create the local checkpoint store', error));
          request.transaction?.abort();
        }
      };
      request.onsuccess = () => {
        const connection = request.result;
        if (settled || closed || unavailable) { connection.close(); return; }
        settled = true;
        rejectOpening = null;
        database = connection;
        connection.onversionchange = () => invalidate(failure('Local checkpoint database changed in another tab. Reload this tab before saving locally again.'));
        connection.onclose = () => invalidate(failure('Local checkpoint database connection was lost. Reload this tab before saving locally again.'));
        resolve(connection);
      };
    });
    return opening;
  };
  const transact = async <T, R>(
    mode: IDBTransactionMode,
    stores: string[],
    create: (transaction: IDBTransaction) => IDBRequest<R>,
    result: (value: R, transaction: IDBTransaction) => T,
  ): Promise<T> => {
    const connection = await connect();
    if (unavailable) throw unavailable;
    let transaction: IDBTransaction;
    try { transaction = connection.transaction(stores, mode); }
    catch (error) { throw failure('Could not start a local checkpoint transaction', error); }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let value: T;
      let request: IDBRequest<R> | null = null;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        active.delete(transaction);
        reject(error);
        try { transaction.abort(); } catch { /* Already aborted or completed. */ }
      };
      active.set(transaction, fail);
      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        active.delete(transaction);
        resolve(value);
      };
      transaction.onabort = () => fail(failure('Local checkpoint transaction was aborted; the previous checkpoint was retained', transaction.error));
      transaction.onerror = () => fail(failure('Local checkpoint transaction failed; the previous checkpoint was retained', transaction.error ?? request?.error));
      try {
        request = create(transaction);
        request.onerror = () => fail(failure('Local checkpoint request failed; the previous checkpoint was retained', request?.error));
        request.onsuccess = () => {
          try { value = result(request!.result, transaction); }
          catch (error) { fail(error instanceof ProjectConflict ? error : failure('Could not read the local checkpoint', error)); }
        };
      } catch (error) { fail(failure('Could not access the local checkpoint store', error)); }
    });
  };
  return {
    read: () => transact('readonly', [STORE], tx => tx.objectStore(STORE).get(KEY), remember),
    write: async record => {
      const copy = checkpoint(record);
      if (copy.id === undefined) {
        await transact('readwrite', [STORE], tx => tx.objectStore(STORE).put(copy, KEY), () => undefined);
        return;
      }
      const id = copy.id;
      const expected = revisions.get(id);
      let savedAt = copy.savedAt;
      await transact('readwrite', [STORE, PROJECTS], tx => tx.objectStore(STORE).get(RECENT), (value, tx) => {
        const recent = recentList(value);
        const stored = recent.find(entry => entry.id === id);
        // A tab that merely looked around saved the same content again; overwriting that loses nothing.
        const known = stored?.savedAt === expected?.savedAt || (stored?.content !== undefined && stored.content === expected?.content);
        if (!known) throw new ProjectConflict();
        if (stored) savedAt = Math.max(savedAt, stored.savedAt + 1);
        const revision = savedAt === copy.savedAt ? copy : { ...copy, savedAt };
        tx.objectStore(STORE).put(revision, KEY);
        tx.objectStore(PROJECTS).put(revision, id);
        const next = [{ id, name: copy.name ?? '', savedAt, ...(copy.content === undefined ? {} : { content: copy.content }) }, ...recent.filter(entry => entry.id !== id)];
        tx.objectStore(STORE).put(next.slice(0, MAX_RECENT_PROJECTS), RECENT);
        for (const dropped of next.slice(MAX_RECENT_PROJECTS)) tx.objectStore(PROJECTS).delete(dropped.id);
      });
      revisions.set(id, { savedAt, content: copy.content });
    },
    list: () => transact('readonly', [STORE], tx => tx.objectStore(STORE).get(RECENT), recentList),
    load: id => transact('readonly', [PROJECTS], tx => tx.objectStore(PROJECTS).get(id), remember),
    // One transaction: the stored project, its index entry and a matching reload checkpoint go together.
    remove: id => transact('readwrite', [STORE, PROJECTS], tx => {
      tx.objectStore(PROJECTS).delete(id);
      tx.objectStore(STORE).get(RECENT).onsuccess = event => {
        const value = (event.target as IDBRequest<unknown>).result;
        tx.objectStore(STORE).put(recentList(value).filter(entry => entry.id !== id), RECENT);
      };
      return tx.objectStore(STORE).get(KEY);
    }, (value, tx) => {
      // Compare the id only: a corrupt checkpoint must not block deleting a library project.
      if (typeof value === 'object' && value !== null && 'id' in value && value.id === id) tx.objectStore(STORE).delete(KEY);
    }),
    close: () => {
      if (closed) return;
      closed = true;
      invalidate(failure('Local checkpoint storage is closed.'));
    },
  };
}

/** Debounces immutable completed snapshots and serializes recovery and checkpoint writes. */
export class LocalAutosave {
  private readonly storage: AutosaveStorage;
  private readonly onStatus: (status: AutosaveStatus) => void;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: { readonly project: ProjectFile; readonly id: string | undefined; readonly content: string | undefined } | null = null;
  private tail: Promise<void> = Promise.resolve();
  private running: Promise<void> | null = null;
  private disposed = false;
  private error: string | null = null;
  private errorRevision = 0;

  constructor(storage: AutosaveStorage, onStatus: (status: AutosaveStatus) => void, delayMs = 300) {
    this.storage = storage;
    this.onStatus = onStatus;
    this.delayMs = delayMs;
    this.emit({ state: 'idle' });
  }

  /** The latest changes could not be stored. */
  get failed(): boolean { return this.error !== null; }

  /** With an id, the snapshot is also stored as that recent project. `content` tells edits from view-only saves. */
  schedule(project: ProjectFile, id?: string, content?: string): void {
    if (this.disposed) return;
    this.pending = { project, id, content };
    this.progress({ state: 'pending' });
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => undefined);
    }, this.delayMs);
  }

  flush(): Promise<void> {
    this.clearTimer();
    if (this.disposed) return Promise.resolve();
    if (this.running) return this.running;
    if (!this.pending) return this.tail;
    const operation = this.enqueue(() => this.drain());
    this.running = operation.then(
      () => {
        this.running = null;
        // Include a snapshot scheduled in the completion microtask before this flush settles.
        if (this.pending && !this.disposed) return this.flush();
      },
      error => { this.running = null; throw error; },
    );
    // Timer-triggered and fire-and-forget flushes must not create unhandled rejections.
    void this.running.catch(() => undefined);
    return this.running;
  }

  /** Prefers the stored project with this id; without one, the latest checkpoint from any tab. */
  recover(id?: string | null): Promise<AutosaveRecord | null> {
    return this.enqueue(async () => {
      if (this.disposed) return null;
      try {
        const record = (id ? await this.storage.load(id) : null) ?? await this.storage.read();
        return this.disposed ? null : record;
      } catch (error) {
        this.reportError(error);
        throw error;
      }
    });
  }

  /** Serialized after queued writes, so the list reflects every completed checkpoint. */
  listRecent(): Promise<RecentProject[]> {
    return this.enqueue(() => this.storage.list());
  }

  loadRecent(id: string): Promise<AutosaveRecord | null> {
    return this.enqueue(() => this.storage.load(id));
  }

  /** Serialized after queued writes, so a pending checkpoint cannot recreate the entry afterwards. */
  removeRecent(id: string): Promise<void> {
    return this.enqueue(() => this.storage.remove(id));
  }

  reportError(error: unknown): void {
    if (this.disposed) return;
    const conflict = error instanceof ProjectConflict;
    this.error = conflict ? error.message : message(error);
    this.errorRevision++;
    this.emit({ state: 'error', message: this.error, ...(conflict ? { conflict } : {}) });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
    this.pending = null;
    this.storage.close();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private async drain(): Promise<void> {
    while (!this.disposed && this.pending) {
      const { project, id, content } = this.pending;
      this.pending = null;
      this.clearTimer();
      const revision = this.errorRevision;
      this.progress({ state: 'saving' });
      let savedAt: number;
      try {
        const source = encodeProject(project);
        savedAt = Date.now();
        await this.storage.write(id === undefined ? { source, savedAt } : { source, savedAt, id, name: project.name, ...(content === undefined ? {} : { content }) });
      } catch (error) {
        if (!this.disposed) {
          // A newer snapshot, if present, supersedes the failed one.
          this.pending ??= { project, id, content };
          this.clearTimer();
          this.reportError(error);
        }
        throw error;
      }
      if (this.disposed) return;
      // A late completion cannot erase a capture/decode error reported during this write.
      if (revision === this.errorRevision) this.error = null;
      this.progress(this.pending ? { state: 'pending' } : { state: 'saved', savedAt });
    }
  }

  private progress(status: AutosaveStatus): void {
    if (!this.error) this.emit(status);
  }

  private emit(status: AutosaveStatus): void {
    if (!this.disposed) this.onStatus(status);
  }

  private clearTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
