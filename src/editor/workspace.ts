import { copyName } from './names.ts';
import { ArtworkDocument } from './document.ts';
import type { SvgScene } from '../scene/types.ts';
import { encodeProject } from '../project/codec.ts';
import { PROJECT_FORMAT, PROJECT_VERSION } from '../project/types.ts';
import type { ProjectArtboard, ProjectDocument, ProjectEditor, ProjectFile } from '../project/types.ts';

export interface WorkspaceArtboard {
  readonly id: string;
  readonly name: string;
  readonly source: ProjectArtboard['source'];
  readonly document: ArtworkDocument;
}
interface Structure { readonly boards: readonly WorkspaceArtboard[]; readonly active: string }
interface Entry { readonly label: string; readonly undo: () => void; readonly redo: () => void }
const LIMIT = 100;
/** Save checks name the offending field by its path in the file, which means nothing to the person editing. */
function saveProblem(error: unknown): string {
  const reason = (error instanceof Error ? error.message : String(error)).replace(/^\$\S*: /,'');
  return /^(?:Must be within|Expected a finite number)/.test(reason) ? 'a number is too large or too small.' : reason;
}
export function defaultEditor(): ProjectEditor {
  return {mode:'setup',selection:[],boneSelection:null,rigVisible:true,meshVisible:false,expanded:[],
    camera:{x:0,y:0,zoom:1},timeline:{clipId:null,seconds:0,fps:24,speed:1,loop:true}};
}
function identity(document: ArtworkDocument): readonly unknown[] {
  return [document.scene,document.rig,document.bindings,document.weightedBindings,document.clips,document.stateMachine];
}

/** A single ordered history routes document commands and artboard structure changes alike. */
export class ArtworkWorkspace {
  private structure: Structure = {boards:[],active:''};
  private next = 1;
  private past: Entry[] = [];
  private future: Entry[] = [];
  private readonly contexts = new WeakMap<ArtworkDocument,ProjectEditor>();
  private readonly observed = new WeakMap<ArtworkDocument,readonly unknown[]>();
  name = 'Untitled project';
  get artboards(): readonly WorkspaceArtboard[] { return this.structure.boards; }
  get active(): WorkspaceArtboard | null { return this.artboards.find(board => board.id === this.structure.active) ?? null; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  get undoLabel(): string | null { return this.past.at(-1)?.label ?? null; }
  get redoLabel(): string | null { return this.future.at(-1)?.label ?? null; }
  editor(board: WorkspaceArtboard): ProjectEditor { return this.contexts.get(board.document) ?? defaultEditor(); }
  setEditor(board: WorkspaceArtboard,editor: ProjectEditor): void { this.contexts.set(board.document,editor); }
  switchTo(id: string): void {
    if (!this.artboards.some(board => board.id === id)) throw new Error('Unknown artboard');
    this.structure = {...this.structure,active:id};
  }
  private watch(board: WorkspaceArtboard): void {
    this.observed.set(board.document,identity(board.document));
    board.document.setCommitValidator(state => {
      try { encodeProject(this.capture(board.document,state,true)); }
      catch (error) { throw new Error('This edit was not applied because the project could no longer be saved: '+saveProblem(error)); }
    });
  }
  /** Called only after gestures finish, never for a preview or a selection/view change. */
  observe(): void {
    for (const board of this.artboards) {
      const current = identity(board.document),previous = this.observed.get(board.document);
      if (previous?.every((value,index) => value === current[index])) continue;
      this.observed.set(board.document,current);
      if (!previous) continue;
      this.recordDocument(board);
    }
  }
  private recordDocument(board: WorkspaceArtboard, previous?: Structure): void {
    const next = this.structure;
    const apply = (redo: boolean): void => {
      if (previous) this.structure = redo ? next : previous;
      else this.switchTo(board.id);
      if (!(redo ? board.document.redo() : board.document.undo())) throw new Error('Workspace history is out of sync');
      this.observed.set(board.document,identity(board.document));
    };
    this.record({label:board.document.undoLabel ?? 'Edit artwork',undo:() => apply(false),redo:() => apply(true)});
  }
  /** Filling an empty board replaces its primary source in the same validated history entry. */
  placeScene(scene: SvgScene,name: string,source: ProjectArtboard['source'],adoptCanvas = false): boolean {
    const board = this.active;
    if (!board) throw new Error('Select an artboard before placing artwork.');
    if (board.document.scene.root.children.length) return board.document.placeScene(scene,name);
    this.observe();
    const previous = this.structure;
    this.structure = {...previous,boards:previous.boards.map(item => item === board ? {...item,source} : item)};
    try {
      if (!board.document.placeScene(scene,name,adoptCanvas)) { this.structure = previous; return false; }
    } catch (error) { this.structure = previous; throw error; }
    this.observed.set(board.document,identity(board.document));
    this.recordDocument(board,previous);
    return true;
  }
  renameProject(name: string): boolean {
    this.observe();
    const before = this.name;
    if (name === before) return false;
    try { encodeProject({...this.capture(),name}); } catch (error) { throw new Error('Rename project was not applied: '+saveProblem(error)); }
    this.name = name;
    this.record({label:'Rename project',undo:() => { this.name = before; },redo:() => { this.name = name; }});
    return true;
  }
  private record(entry: Entry): void {
    this.past.push(entry); if (this.past.length > LIMIT) this.past.shift(); this.future = [];
  }
  private change(label: string,next: Structure): void {
    const before = this.structure;
    this.structure = next;
    try { encodeProject(this.capture()); } catch (error) { this.structure = before; throw new Error(`${label} was not applied: ${saveProblem(error)}`); }
    this.record({label,undo:() => { this.structure = before; },redo:() => { this.structure = next; }});
  }
  add(document: ArtworkDocument,name: string,source: ProjectArtboard['source'],editor: ProjectEditor = {
    ...defaultEditor(),expanded:[document.scene.root.id,...document.scene.root.children.filter(node => node.kind === 'group').map(node => node.id)],
  }): WorkspaceArtboard {
    this.observe();
    const board = {id:'artboard-'+this.next++,name,source,document};
    this.contexts.set(document,editor);
    const next = {boards:[...this.artboards,board],active:board.id};
    if (!this.artboards.length) {
      const before = this.structure;
      this.structure = next;
      try { encodeProject(this.capture()); } catch (error) { this.structure = before; throw error; }
      this.name = name === 'Artboard 1' ? 'Untitled project' : name;
    } else this.change('Add artboard',next);
    this.watch(board);
    return board;
  }
  rename(id: string,name: string): boolean {
    this.observe();
    const board = this.artboards.find(board => board.id === id);
    if (!board || board.name === name) return false;
    if (!name.trim()) throw new Error('An artboard needs a name. The previous name was kept.');
    this.change('Rename artboard',{...this.structure,boards:this.artboards.map(board => board.id === id ? {...board,name} : board)});
    return true;
  }
  duplicate(id: string): WorkspaceArtboard {
    const board = this.artboards.find(board => board.id === id);
    if (!board) throw new Error('Unknown artboard');
    const editor = this.editor(board);
    const copy = ArtworkDocument.fromProject({id:board.id,name:board.name,source:board.source,document:board.document.projectState(),editor});
    return this.add(copy,copyName(board.name,new Set(this.artboards.map(item => item.name))),board.source,editor);
  }
  /** Swap an artboard's whole document as one history entry. Undo brings back the old document with its own history. */
  replaceDocument(project: ProjectArtboard,label: string): void {
    this.observe();
    const old = this.artboards.find(board => board.id === project.id);
    if (!old) throw new Error('Unknown artboard');
    const board = {...old,document:ArtworkDocument.fromProject(project)};
    this.contexts.set(board.document,project.editor);
    this.change(label,{...this.structure,boards:this.artboards.map(item => item === old ? board : item)});
    this.watch(board);
  }
  remove(id: string): boolean {
    this.observe();
    if (this.artboards.length < 2) return false;
    const index = this.artboards.findIndex(board => board.id === id);
    if (index < 0) return false;
    const boards = this.artboards.filter(board => board.id !== id);
    this.change('Delete artboard',{boards,active:this.structure.active === id ? boards[Math.min(index,boards.length-1)]!.id : this.structure.active});
    return true;
  }
  undo(): boolean {
    this.observe(); const entry = this.past.pop(); if (!entry) return false;
    entry.undo(); this.future.push(entry); return true;
  }
  redo(): boolean {
    this.observe(); const entry = this.future.pop(); if (!entry) return false;
    entry.redo(); this.past.push(entry); return true;
  }
  capture(replacing?: ArtworkDocument,state?: ProjectDocument,neutral = false): ProjectFile {
    return {format:PROJECT_FORMAT,version:PROJECT_VERSION,name:this.name,activeArtboardId:this.structure.active,nextArtboard:this.next,
      artboards:this.artboards.map(board => {
        const document = board.document === replacing ? state! : board.document.projectState();
        const saved = this.editor(board),doc = board.document;
        const editor = neutral ? defaultEditor() : {...saved,
          mode:doc.animating ? 'animate' as const : doc.mode,selection:doc.selection,boneSelection:doc.rigSelection,
          expanded:saved.expanded.filter(id => doc.nodes.get(id)?.kind === 'group'),
          timeline:{...saved.timeline,clipId:document.clips.some(clip => clip.id === saved.timeline.clipId) ? saved.timeline.clipId : document.clips[0]?.id ?? null}};
        return {id:board.id,name:board.name,source:board.source,document,editor};
      })};
  }
  static fromProject(project: ProjectFile): ArtworkWorkspace {
    const workspace = new ArtworkWorkspace(); workspace.name = project.name; workspace.next = project.nextArtboard;
    const boards = project.artboards.map(board => {
      const next = {id:board.id,name:board.name,source:board.source,document:ArtworkDocument.fromProject(board)};
      workspace.contexts.set(next.document,board.editor); return next;
    });
    workspace.structure = {boards,active:project.activeArtboardId};
    for (const board of boards) workspace.watch(board);
    return workspace;
  }
}
