import { importSvg } from '../import/svg.ts';
import type { ImportIssue, SceneNode } from '../scene/types.ts';
import type { SvgScene } from '../scene/types.ts';
import { ikLimbOf, similarityScale } from '../rig/authoring.ts';
import type { RigMode, RigSelection } from '../rig/authoring.ts';
import { PathControls } from './path-controls.ts';
import { ShapeControls } from './shape-controls.ts';
import { ComponentControls, defaultComponent, placeable, placedFrames, placedPicture, usersOf } from './component-controls.ts';
import { boneDeletionNote, RigControls } from './rig-controls.ts';
import { BindingControls } from './binding-controls.ts';
import { WeightControls } from './weight-controls.ts';
import { MAX_WEIGHT_STROKE_POINTS } from '../rig/weight-edit.ts';
import { MAX_RIG_GUIDE_BYTES } from '../rig/guide.ts';
import { IDENTITY, inverse, multiply, transform } from '../math/affine.ts';
import type { Affine } from '../math/affine.ts';
import { copyName } from './names.ts';
import type { ArtworkCopy } from './artwork-copy.ts';
import { ArtworkDocument } from './document.ts';
import { ArtworkStage } from './stage.ts';
import type { EditorTool, SelectionBounds } from './stage.ts';
import { installPanelResizers } from './panels.ts';
import { TimelineControls } from './timeline-controls.ts';
import { PoseControls } from './pose-controls.ts';
import { installNumberScrubbing } from './number-scrub.ts';
import { evaluateAnimationPreview } from '../animation/preview.ts';
import { decodeProject, encodeProject, MAX_PROJECT_BYTES } from '../project/codec.ts';
import type { ProjectArtboard, ProjectEditor, ProjectFile } from '../project/types.ts';
import { ArtworkWorkspace, defaultEditor } from './workspace.ts';
import type { AnimationClip } from '../animation/clips.ts';
import { evaluateRigid } from '../rig/binding.ts';
import { evaluateWeighted } from '../rig/weighted.ts';
import { createAutosaveStorage, LocalAutosave } from '../project/autosave.ts';
import type { AutosaveStatus } from '../project/autosave.ts';
import { ExportControls } from './export-controls.ts';
import { StateMachineControls } from './state-machine-controls.ts';
import { AssistantControls } from './assistant-controls.ts';
import { ContextMenu } from './context-menu.ts';
import { keyLabel, SHORTCUT_GROUPS } from './shortcuts.ts';
import type { MenuEntry } from './context-menu.ts';
/** Empty clip: Animate evaluates rest-based defaults until the user creates a clip. Frozen for preview caching. */
const REST_CLIP: AnimationClip = Object.freeze({id:'rest',name:'Rest',duration:1,tracks:Object.freeze([])});

function element<T extends HTMLElement>(id: string): T {
  const value = document.getElementById(id);
  if (!value) throw new Error('Missing workspace element '+id);
  return value as T;
}
function make<K extends keyof HTMLElementTagNameMap>(tag: K,className = '',text?: string): HTMLElementTagNameMap[K] {
  const value = document.createElement(tag); value.className = className;
  if (text !== undefined) value.textContent = text;
  return value;
}
const format = (value: number) => value.toLocaleString('en-US',{maximumFractionDigits:3});
const abort = new AbortController();
const signal = abort.signal;
const removeNumberScrubbing = installNumberScrubbing();
const hierarchy = element('hierarchy'),inspector = element('inspector-content'),status = element('status');
const fileInput = element<HTMLInputElement>('svg-file'),importButton = element<HTMLButtonElement>('import-svg');
const projectInput = element<HTMLInputElement>('project-file');
const guideInput = element<HTMLInputElement>('rig-guide-file'),guideButton = element<HTMLButtonElement>('import-rig-guide');
const openProjectButton = element<HTMLButtonElement>('open-project'),saveProjectButton = element<HTMLButtonElement>('save-project');
const exportButton = element<HTMLButtonElement>('export-open');
const projectErrorDialog = element<HTMLDialogElement>('project-error');
let fileBusy = false;
let workspaceChanging = false;
const artboardButton = element<HTMLButtonElement>('artboard-context');
const projectName = element<HTMLInputElement>('document-name');
const reportButton = element<HTMLButtonElement>('report-trigger'),reportDialog = element<HTMLDialogElement>('import-report');
const rows = new Map<string,HTMLElement>(),expanded = new Set<string>();
const guideNotes = new WeakMap<ArtworkDocument, string>();
let model: ArtworkDocument | null = null;
let workspace = new ArtworkWorkspace();
let activeBoardId: string | null = null;
let focused: string | null = null;
let activeTool: EditorTool = 'select';
let stageGesture = false;
let boneGesture = false;
let boneClips: readonly AnimationClip[] = [];
/** Setup view preference: a fully selected character takes its skeleton along. */
let moveSkeleton = true;
let weightGesture = false;
let rigVisible = true;
let renderedScene: SvgScene | null = null;
let lastReport: readonly ImportIssue[] = [];
let reportFilename = '';
type TransformField = 'x'|'y'|'rotation'|'scale-x'|'scale-y';
let fieldGesture: {input:HTMLInputElement;field:TransformField;bounds:SelectionBounds;valid:boolean;delta:Affine} | null = null;
/** `animate` nudges go through the timeline, which keys them or keeps an unkeyed preview. */
let nudge: {x:number;y:number;keys:Set<string>;animate:boolean;bone:RigSelection|null;points:boolean} | null = null;
const pathControls: PathControls = new PathControls({
  getDocument:() => model,
  isActive:() => activeTool === 'points',
  onActivate:() => setTool('points'),
  onCommand:(label,command) => runCommand(label,command),
  onGestureState:active => { stageGesture = active; },
  onPreview:() => refreshScene(),
  onCommit:() => refreshDocument(),
  onMessage:text => { status.textContent = text; },
  onError:error => showError(error),
});
/** The last copy. Its token travels on the system clipboard, so a newer copy from elsewhere wins. */
let clipboard: {token:string;layers:ArtworkCopy|null} | null = null;
let autosaveIdentity: readonly unknown[] | null = null;
/** Authored content only: a second tab that just looks around must not count as an edit. */
let contentIdentity: readonly unknown[] = [];
let contentToken: string = crypto.randomUUID();
/** Content known to exist outside this page: autosaved, downloaded, or opened from storage or a file. */
let safeToken: string | null = null;
let restoringAutosave = false;
let recoveryObsolete = false;
let autosaveStopping = false;
/** Local identity of the open project in the recent-projects library. */
let projectId: string = crypto.randomUUID();

const stage = new ArtworkStage(element('stage-host'),{
  points:pathControls,
  onSelect:(id,additive) => selectNode(id,additive ? 'toggle' : 'replace'),
  onCameraChange:camera => {
    const zoom = camera.zoom*100;
    element<HTMLOutputElement>('zoom-value').value = (zoom < 10 ? format(zoom) : Math.round(zoom))+'%';
    queueMicrotask(scheduleCompletedAutosave);
  },
  onTransform:(phase,delta,turn) => {
    if (!model || weightControls.posedPreview) return false;
    if (model.animating) return timeline.artworkGesture(phase,delta,turn);
    try {
      if (phase === 'start') {
        finishField(); finishNudge();
        model.beginGesture(activeTool === 'rotate' ? 'Rotate artwork' : activeTool === 'scale' ? 'Scale artwork' : 'Move artwork',moveSkeleton);
        stageGesture = true; return true;
      }
      if (!stageGesture) return false;
      if (phase === 'preview') { model.previewTransform(delta); refreshScene(); return true; }
      if (phase === 'cancel') model.cancelGesture();
      else { model.previewTransform(delta); model.commitGesture(); }
      stageGesture = false; refreshDocument();
      status.textContent = phase === 'cancel' ? 'Transform cancelled.' : 'Artwork transformed.'+skeletonNote(delta);
      return true;
    } catch (error) {
      if (stageGesture) { model.cancelGesture(); stageGesture = false; refreshDocument(); }
      showError(error); return false;
    }
  },
  onSelectBone:selection => selectBone(selection),
  onCreateBone:(parentId,start,end) => runCommand('Bone created.',doc => doc.createBone(parentId,start,end)),
  onBoneTransform:(phase,selection,edit,turn) => {
    if (!model || !rigVisible || weightControls.posedPreview) return false;
    if (model.animating) return timeline.boneGesture(phase,selection,edit,turn);
    try {
      if (phase === 'start') {
        finishField(); finishNudge(); rigControls.finishGesture();
        model.beginBoneGesture(selection.id,model.mode === 'pose' ? 'Pose bone' : 'Edit rest bone');
        boneGesture = true; boneClips = model.clips; return true;
      }
      if (!boneGesture) return false;
      if (phase === 'preview') { model.previewBone(edit); refreshScene(); return true; }
      const clips = boneClips;
      if (phase === 'cancel') model.cancelGesture();
      else { model.previewBone(edit); model.commitGesture(); }
      boneGesture = false; refreshDocument();
      status.textContent = phase === 'cancel' ? 'Bone gesture cancelled.' : model.mode === 'pose' ? 'Pose updated; rest skeleton unchanged.'
        : 'Rest skeleton updated.'+(clips !== model.clips ? ' Its animation keeps the same motion.' : '');
      return true;
    } catch (error) {
      if (boneGesture) { model.cancelGesture(); boneGesture = false; refreshDocument(); }
      showError(error); return false;
    }
  },
  onSelectWeightVertex:(vertex,additive) => weightControls.selectVertex(vertex,additive),
  onWeightTarget:nodeId => weightControls.setTarget(nodeId),
  onSelectArtboard:id => { if (id !== workspace.active?.id) changeArtboards(() => workspace.switchTo(id)); },
  onResizeArtboard:(width,height) => runCommand('Artboard resized; artwork and skeleton unchanged.',doc => doc.resizeArtboard(width,height)),
  onBoneInfluence:(boneId,influence) => runCommand('Bone influence updated; weighted artwork reweighted.',doc => doc.setBoneInfluence(boneId,influence)),
  onWeightStroke:(phase,points,brush) => {
    if (!model) return false;
    try {
      if (phase === 'start') {
        finishField(); finishNudge(); rigControls.finishGesture();
        const context = weightControls.context();
        if (!context) { status.textContent = 'Choose a bone before painting weights.'; return false; }
        if (model.mode !== 'setup') { status.textContent = 'Switch to Setup to paint weights; Pose only previews them.'; return false; }
        model.beginWeightGesture(context.nodeId,context.boneId,brush.operation === 'smooth' ? 'Smooth weights' : 'Paint weights',weightControls.posedPreview);
        weightGesture = true; return true;
      }
      if (!weightGesture) return false;
      if (phase === 'preview') { model.previewWeightStroke(points,brush); refreshScene(); return true; }
      let changed = false;
      if (phase === 'cancel') model.cancelGesture();
      else changed = model.commitGesture();
      weightGesture = false; refreshDocument();
      status.textContent = phase === 'cancel' ? 'Weight stroke cancelled.'
        : !changed ? 'Stroke changed no weights (it missed the target mesh or had zero strength).'
          : points.length >= MAX_WEIGHT_STROKE_POINTS ? `Stroke reached the ${format(MAX_WEIGHT_STROKE_POINTS)}-sample limit and was committed; start a new stroke to continue.`
            : 'Weight stroke committed.';
      return true;
    } catch (error) {
      if (weightGesture) { model.cancelGesture(); weightGesture = false; refreshDocument(); }
      showError(error); return false;
    }
  },
});
const removeResizers = installPanelResizers(element('workspace'),element('layers-panel'),element('inspector-panel'),
  element('layers-separator'),element('inspector-separator'));
const rigControls = new RigControls({
  getDocument:() => model,
  isVisible:() => rigVisible,
  onSelect:selection => selectBone(selection),
  onMode:mode => setMode(mode),
  onVisibility:() => {
    if (stageGesture || boneGesture || weightGesture) return;
    finishField(); finishNudge(); rigControls.finishGesture();
    rigVisible = !rigVisible;
    if (!rigVisible && activeTool === 'bone') setTool('select');
    refreshDocument(); status.textContent = rigVisible ? 'Skeleton shown.' : 'Skeleton hidden; authored bones and pose retained.';
  },
  onRoot:keyboard => {
    if (!model || model.mode !== 'setup' || stageGesture || boneGesture || weightGesture) return;
    finishField(); finishNudge(); rigControls.finishGesture();
    if (keyboard) {
      // Nothing to drag with: lay the bone along the selected artwork, or across the middle of the artboard.
      const {width,height} = model.scene,bounds = model.selection.length ? stage.selectionBounds() : null;
      const box = bounds && Math.max(bounds.width,bounds.height) > 0 ? bounds
        : {x:width*3/8,y:height/2,width:width/4,height:0};
      const wide = box.width >= box.height,x = box.x+box.width/2,y = box.y+box.height/2;
      const start = wide ? {x:box.x,y} : {x,y:box.y},end = wide ? {x:box.x+box.width,y} : {x,y:box.y+box.height};
      runCommand('Root bone placed. Adjust its length, position and rotation in the Inspector.',doc => doc.createBone(null,start,end));
      return;
    }
    model.selectBone(null); rigVisible = true; setTool('bone'); refreshDocument();
    status.textContent = 'Draw a new root bone by dragging on the artboard.';
  },
  onCommand:(label,command) => { runCommand(label,command); },
  onPreview:() => refreshScene(),
  onCommit:preserveInspector => {
    if (preserveInspector) { refreshScene(); updateActions(); }
    else refreshDocument();
  },
  onError:error => showError(error),
  onInfluencePreview:preview => stage.setInfluencePreview(preview),
});
const bindingControls = new BindingControls({
  getDocument:() => model,
  onCommand:(label,command) => { runCommand(label,command); },
});
const weightControls = new WeightControls({
  getDocument:() => model,
  isActive:() => activeTool === 'weights',
  onActivate:() => setTool('weights'),
  onPosePreview:enabled => {
    if (!model || model.animating || weightGesture || boneGesture || stageGesture) return;
    if (enabled && model.mode === 'pose') void setMode('setup');
    if (activeTool !== 'weights') setTool('weights');
    weightControls.setPosedPreview(enabled);
    refreshDocument();
  },
  onSelectBone:selection => selectBone(selection),
  onCommand:(label,command) => { runCommand(label,command,true); },
  onViewChange:render => { refreshScene(); if (render) renderInspector(); },
  onError:error => showError(error),
});
const timeline = new TimelineControls({
  onClipSwitch:doc => exportControls.resetTarget(doc),
  getDocument:() => model,
  showPivot:center => stage.setRotationPivot(center),
  selectionCenter:() => stage.rotationPivot(true),
  onAnimate:() => {
    if (!model || !prepareTimeline()) return;
    try {
      enterAnimate(model);
      refreshDocument();
      status.textContent = poseControls.hasWaitingPose(model) ? 'Animate shows the clip. To use your pose from the Pose tab here, choose Use pose from Pose tab in the Inspector.'
        : 'Animate · Choose a bone or artwork. Drag on the stage or insert a key on the timeline.';
    } catch (error) { showError(error); }
  },
  onCommand:(label,command) => { runCommand(label,command); },
  onPreview:() => {
    try { refreshScene(); }
    catch (error) { timeline.pause(); showError(error); }
  },
  onError:error => showError(error),
  onRetry:() => clearError(),
  onGestureState:active => { stageGesture = active; },
  onCommit:() => refreshDocument(),
  onMessage:text => { status.textContent = text; },
  prepare:() => prepareTimeline(),
  onSelectTarget:target => { if (target.target === 'bone') selectBone({id:target.id,part:'bone'}); else selectNode(target.id); },
});
const shapeControls = new ShapeControls(() => model,timeline);
const componentControls = new ComponentControls({
  getWorkspace:() => workspace,
  getDocument:() => model,
  change:(id,component) => { if (!runCommand('Component updated.',doc => doc.setComponent(id,component))) renderInspector(); },
  open:id => { void changeArtboards(() => workspace.switchTo(id)); },
});
function enterAnimate(doc: ArtworkDocument): void {
  doc.setAnimating(true);
  setTool('select');
}
const poseControls = new PoseControls({getDocument:() => model,timeline,onCommand:runCommand,enterAnimate,refresh:refreshDocument,status,signal});
const localAutosave = new LocalAutosave(createAutosaveStorage(),renderAutosaveStatus);

/** The project open in this tab. Session storage survives a reload but is not shared with other tabs. */
const TAB_PROJECT = 'rigleaf-tab-project';
function rememberTabProject(): void {
  try { sessionStorage.setItem(TAB_PROJECT,projectId); } catch { /* Storage denied: reload falls back to the latest checkpoint. */ }
}
function tabProject(): string | null {
  try { return sessionStorage.getItem(TAB_PROJECT); } catch { return null; }
}

function renderAutosaveStatus(value: AutosaveStatus): void {
  const output = element<HTMLOutputElement>('autosave-status');
  output.dataset.state = value.state;
  output.value = value.state === 'error' ? value.conflict ? 'Changed in another tab' : 'Autosave failed · Save project'
    : value.state === 'pending' ? 'Autosave pending…'
      : value.state === 'saving' ? 'Autosaving…'
        : value.state === 'saved' ? 'Autosaved locally' : 'No local autosave yet';
  if (value.state === 'error') {
    element('autosave-error-text').textContent = value.conflict ? value.message!
      : 'Local autosave/recovery failed: '+(value.message ?? 'Browser storage is unavailable. Use Save project to download your work.');
    element('autosave-keep').hidden = !value.conflict;
    element('autosave-error').hidden = false;
  } else if (value.state === 'saved') { element('autosave-error').hidden = true; safeToken = contentToken; }
}
function updateContent(): void {
  const identity = [workspace.name,...workspace.artboards.flatMap(board => {
    const doc = board.document;
    return [board.id,board.name,doc,doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips,doc.stateMachine];
  })];
  if (contentIdentity.length === identity.length && contentIdentity.every((value,index) => value === identity[index])) return;
  contentIdentity = identity; contentToken = crypto.randomUUID();
}
element('autosave-keep').addEventListener('click',() => {
  if (!model || !prepareProjectAction()) return;
  try { workspace.renameProject(copyName(workspace.name,new Set([workspace.name]))); }
  catch (error) { showError(error); return; }
  projectId = crypto.randomUUID(); autosaveIdentity = null;
  activateArtboard(); scheduleCompletedAutosave();
  status.textContent = 'Your version continues as “'+workspace.name+'”. The other tab keeps the original.';
},{signal});
window.addEventListener('beforeunload',event => {
  if (!model || !localAutosave.failed) return;
  updateContent();
  if (contentToken !== safeToken) { event.preventDefault(); event.returnValue = true; }
},{signal});

function authoredIdentity(): readonly unknown[] {
  return [workspace.name,workspace.active?.id,...workspace.artboards.flatMap(board => {
    const doc = board.document,editor = doc === model ? captureEditor() : workspace.editor(board);
    return [board.id,board.name,doc,doc.scene,doc.rig,doc.bindings,doc.weightedBindings,doc.clips,doc.stateMachine,
      doc.selection,doc.rigSelection,doc.mode,doc.animating,editor.rigVisible,editor.meshVisible,editor.expanded.join(','),
      editor.camera.x,editor.camera.y,editor.camera.zoom,editor.camera.fitted,editor.timeline.clipId,editor.timeline.seconds,
      editor.timeline.fps,editor.timeline.speed,editor.timeline.loop];
  })];
}

function scheduleCompletedAutosave(): void {
  if (!model || fileBusy || workspaceChanging || restoringAutosave || autosaveStopping
    || model.hasActiveGesture || stageGesture || boneGesture || weightGesture || fieldGesture || nudge) return;
  const identity = authoredIdentity();
  if (autosaveIdentity?.length === identity.length && autosaveIdentity.every((value,index) => value === identity[index])) return;
  try {
    // Capture now, never from a later timer that might observe an uncommitted gesture.
    const project = captureProject();
    autosaveIdentity = identity;
    updateContent();
    localAutosave.schedule(project,projectId,contentToken);
    rememberTabProject();
  } catch (error) { localAutosave.reportError(error); }
}

async function recoverLocalProject(): Promise<void> {
  try {
    const checkpoint = await localAutosave.recover(tabProject());
    // Explicit file intent wins even if a slow database open finishes afterward.
    if (!checkpoint || recoveryObsolete || model || fileBusy || autosaveStopping) return;
    const project = decodeProject(checkpoint.source),next = prepareWorkspace(project);
    restoringAutosave = true;
    try {
      if (checkpoint.id) { projectId = checkpoint.id; rememberTabProject(); }
      publishWorkspace(next,checkpoint.content);
      autosaveIdentity = authoredIdentity();
    } finally { restoringAutosave = false; }
    element<HTMLOutputElement>('autosave-status').value = 'Recovered local autosave';
    element('autosave-status').dataset.state = 'saved';
    status.textContent = 'Recovered local autosave · '+project.name+'. History starts fresh; playback is paused.';
  } catch (error) { if (!autosaveStopping) localAutosave.reportError(error); }
}

function prepareTimeline(): boolean {
  if (!model || stageGesture || boneGesture || weightGesture) return false;
  finishField(); finishNudge(); rigControls.finishGesture();
  return true;
}

let shownError = '';
function showError(error: unknown): void { status.textContent = shownError = error instanceof Error ? error.message : String(error); }
function clearError(): void { if (shownError && status.textContent === shownError) status.textContent = ''; }
function topSelection(): readonly SceneNode[] {
  if (!model) return [];
  const selected = new Set(model.selection);
  return model.selection.filter(id => {
    let parent = model!.parentId(id);
    while (parent) { if (selected.has(parent)) return false; parent = model!.parentId(parent); }
    return true;
  }).map(id => model!.nodes.get(id)!);
}
function refreshScene(): void {
  if (!model) return;
  // Editing a shape key shows that outline in place of the base.
  const shaped = pathControls.display(), scene = shaped?.scene ?? model.scene;
  if (scene !== renderedScene) { stage.updateScene(scene); renderedScene = scene; }
  stage.select(model.selection);
  // Animate always evaluates a clip; without one, a frozen empty clip shows the rest-based defaults
  // rather than the retained manual Pose, so creating the first clip causes no jump.
  const preview = timeline.preview;
  const clip = model.animating ? (timeline.previewClip ?? (preview && model.clips.find(candidate => candidate.id === preview.clipId))) || REST_CLIP : null;
  if (clip) {
    const frame = evaluateAnimationPreview(model.scene,model.rig,model.bindings,model.weightedBindings,clip,
      clip === REST_CLIP ? 0 : preview!.seconds,clip === REST_CLIP ? false : preview!.loop);
    stage.setRig(frame.rig,model.rigSelection,'pose',rigVisible,model.bindings,model.weightedBindings);
    stage.setWeightEditing(null);
    stage.setAnimationPreview(frame);
  } else {
    stage.setAnimationPreview(null);
    stage.setRig(model.rig,model.rigSelection,weightControls.posedPreview ? 'pose' : model.mode,rigVisible,model.bindings,weightControls.candidateBindings() ?? shaped?.weightedBindings ?? model.weightedBindings);
    stage.setWeightEditing(activeTool === 'weights' || weightControls.candidateBindings() !== null ? weightControls.context() : null);
  }
  stage.setComponents(placedFrames(workspace,model,clip && clip !== REST_CLIP ? timeline.clock : 0));
  stage.setPathEditing(activeTool === 'points' ? pathControls.context() : null);
  stage.setWeightEnvelopes(model.animating ? [] : weightControls.envelopes());
  shapeControls.sync();
  renderDeformationWarnings();
  element<HTMLButtonElement>('toggle-mesh').disabled = model.weightedBindings.size === 0;
}
let shownWarnings = '';
function renderDeformationWarnings(): void {
  const warnings = stage.deformationWarnings,panel = element('deformation-warning'),key = JSON.stringify(warnings.map(({nodeId,message}) => [nodeId,model!.nodes.get(nodeId)?.name,message]));
  panel.hidden = warnings.length === 0;
  if (key === shownWarnings) return;
  shownWarnings = key;
  panel.replaceChildren(...warnings.slice(0,3).map(({nodeId,message}) => {
    const row = make('div'),layer = make('button','',model!.nodes.get(nodeId)?.name ?? nodeId);
    layer.type = 'button'; layer.title = 'Select this layer'; layer.addEventListener('click',() => selectNode(nodeId));
    row.append(layer,': '+message); return row;
  }),...(warnings.length > 3 ? [make('div','','and '+(warnings.length-3)+' more layers')] : []));
}
function refreshDocument(): void {
  if (!model) return;
  element('rig-guide-notes').textContent = guideNotes.get(model) ?? '';
  element('rig-guide-details').hidden = !guideNotes.has(model);
  stage.setInfluencePreview(null);
  timeline.render();
  // Undo, detach, path deletion or bone deletion can remove the last weighted target under the Weights tool.
  if (activeTool === 'weights' && !model.weightedBindings.size && !stageGesture && !boneGesture && !weightGesture) setTool('select');
  if (activeTool === 'points' && (model.mode !== 'setup' || model.animating)) setTool('select');
  for (const id of model.selection) {
    let parent = model.parentId(id);
    while (parent) { expanded.add(parent); parent = model.parentId(parent); }
  }
  refreshScene(); renderTree(); rigControls.render(); renderInspector(); updateActions(); renderArtboards(); stateControls.render();
  element('layer-count').textContent = String(model.nodes.size);
  artboardButton.setAttribute('aria-pressed',String(model.selection.length === 1 && model.selection[0] === model.scene.root.id));
}
function updateActions(): void {
  if (!stageGesture && !boneGesture && !weightGesture && !fieldGesture && !nudge) workspace.observe();
  saveProjectButton.disabled = !model || fileBusy; exportButton.disabled = !model || fileBusy;
  guideButton.disabled = !model || fileBusy || weightControls.posedPreview || model.mode !== 'setup' || model.animating || model.hasActiveGesture
    || stageGesture || boneGesture || weightGesture;
  if (model) {
    element('rig-next-step').textContent = model.animating
      ? 'Drag a bone or layer to animate it. Play to preview the clip.'
      : weightControls.posedPreview ? 'Paint the bent mesh. Show rest position to edit bones or artwork.'
      : model.mode === 'pose' ? 'Drag a bone or its tip to bend it. Hold Shift on the tip to stretch. Record pose to keep it in a clip.'
      : !model.scene.root.children.length ? 'Import an SVG to fill this artboard.'
      : !model.rig.bones.length ? 'Press B and drag across the artwork to draw a bone. Drag again to extend the chain.'
      : !model.bindings.size && !model.weightedBindings.size ? 'Select artwork and bind it in the Inspector. Use rigid for pieces or weights for bends.'
      : 'Switch to Pose to test your rig, or Animate to record motion.';
    importButton.title = model.scene.root.children.length ? 'Import on a new artboard. Use Place SVG to add to this one.' : 'Fill this artboard and adopt the SVG size';
  }
  const editable = !weightControls.posedPreview && !!model?.canEditSelection();
  element<HTMLButtonElement>('tool-weights').disabled = !model?.weightedBindings.size || model.animating;
  element<HTMLButtonElement>('tool-points').disabled = !model || model.mode !== 'setup' || model.animating || weightControls.posedPreview;
  const targets = topSelection();
  for (const id of ['duplicate','delete','bring-forward','send-backward']) element<HTMLButtonElement>(id).disabled = !editable;
  element<HTMLButtonElement>('group').disabled = !editable || !targets.length ||
    targets.some(node => model!.parentId(node.id) !== model!.parentId(targets[0]!.id));
  element<HTMLButtonElement>('ungroup').disabled = !editable || !targets.length ||
    targets.some(node => node.kind !== 'group' || node.component || node.opacity !== 1 || node.clipPath !== null);
  const undo = element<HTMLButtonElement>('undo'),redo = element<HTMLButtonElement>('redo');
  undo.disabled = !workspace.canUndo; redo.disabled = !workspace.canRedo;
  undo.title = workspace.undoLabel ? 'Undo '+workspace.undoLabel : 'Nothing to undo';
  redo.title = workspace.redoLabel ? 'Redo '+workspace.redoLabel : 'Nothing to redo';
  element('history-status').textContent = workspace.canUndo ? 'Last edit: '+workspace.undoLabel : 'No document edits';
  scheduleCompletedAutosave();
}
function runCommand(label: string | (() => string),command: (document: ArtworkDocument) => boolean,weightCommand = false): boolean {
  if (!weightCommand && weightControls.posedPreview) { status.textContent = 'Return to the rest view before editing artwork or bones.'; return false; }
  if (!model || stageGesture || boneGesture || weightGesture) return false;
  timeline.pause();
  finishField(); finishNudge(); rigControls.finishGesture();
  try {
    const changed = command(model);
    if (changed) {
      focused = model.selection.at(-1) ?? focused;
      for (const node of topSelection()) if (node.kind === 'group') expanded.add(node.id);
      refreshDocument();
    }
    status.textContent = !changed ? 'No change.' : typeof label === 'string' ? label : label();
    return changed;
  } catch (error) { showError(error); return false; }
}
function selectNode(id: string | null,mode: 'replace'|'toggle'|'extend' = 'replace',focusTree = false): void {
  if (!model || stageGesture || boneGesture || weightGesture) return;
  timeline.pause();
  finishField(); finishNudge(); rigControls.finishGesture();
  if (id !== null && !model.nodes.has(id)) return;
  let ids: readonly string[] = id === null ? [] : [id];
  if (id && id !== model.scene.root.id && mode !== 'replace') {
    ids = mode === 'toggle' && model.selection.includes(id)
      ? model.selection.filter(value => value !== id) : [...model.selection,id];
  }
  model.select(ids);
  if (id) focused = id;
  for (const selected of model.selection) {
    let parent = model.parentId(selected);
    while (parent) { expanded.add(parent); parent = model.parentId(parent); }
  }
  timeline.render(); renderTree(); refreshScene(); rigControls.render(); renderInspector(); updateActions();
  artboardButton.setAttribute('aria-pressed',String(model.selection.length === 1 && model.selection[0] === model.scene.root.id));
  status.textContent = model.selection.length > 1 ? model.selection.length+' layers selected'
    : model.selection.length ? 'Selected '+model.nodes.get(model.selection[0]!)!.name : 'Selection cleared.';
  if (focusTree && id) rows.get(id)?.focus({preventScroll:true});
  if (id) rows.get(id)?.scrollIntoView({block:'nearest'});
}
function selectBone(selection: RigSelection | null): void {
  if (!model || stageGesture || boneGesture || weightGesture) return;
  timeline.pause();
  finishField(); finishNudge(); rigControls.finishGesture();
  try {
    model.selectBone(selection); refreshDocument();
    status.textContent = selection ? 'Selected '+model.rig.bones.find(bone => bone.id === selection.id)!.name+' · '+selection.part
      : 'Bone selection cleared. Draw a root or select artwork.';
  } catch (error) { showError(error); }
}
async function setMode(mode: RigMode): Promise<void> {
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  weightControls.stopPosedPreview();
  if (weightGesture) setTool('select');
  if (!model || stageGesture || boneGesture) return;
  timeline.pause();
  finishField(); finishNudge(); rigControls.finishGesture();
  try {
    model.setMode(mode);
    if (mode === 'pose' && activeTool !== 'weights') setTool('select');
    refreshDocument();
    status.textContent = mode === 'setup' ? 'Setup defines rest, bindings and weight corrections; rest edits rebind in place.'
      : 'Pose previews deformation; return to Setup to correct weights.';
  } catch (error) { showError(error); }
}
function layerAction(label: string,kind: 'visibility'|'lock',on: boolean): HTMLButtonElement {
  const button = make('button','layer-action'); button.type = 'button'; button.tabIndex = -1;
  button.setAttribute('aria-label',label); button.title = label;
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',kind === 'visibility'
    ? 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0'
    : on ? 'M7 10V7a5 5 0 0 1 10 0v3 M5 10h14v11H5Z' : 'M8 10V7a4 4 0 0 1 7-2 M5 10h14v11H5Z');
  svg.append(path);
  if (kind === 'visibility' && !on) {
    const slash = document.createElementNS(svg.namespaceURI,'path'); slash.setAttribute('d','M3 3 21 21'); svg.append(slash);
  }
  button.append(svg); return button;
}
function renderTree(): void {
  const active = document.activeElement?.closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId;
  rows.clear(); if (!model) return;
  const selection = new Set(model.selection);
  function item(node: SceneNode,depth: number): HTMLElement {
    const entry = make('div','tree-item'); entry.setAttribute('role','treeitem');
    entry.dataset.nodeId = node.id; entry.setAttribute('aria-label',node.name);
    entry.setAttribute('aria-level',String(depth+1)); entry.setAttribute('aria-selected',String(selection.has(node.id)));
    entry.tabIndex = focused === node.id ? 0 : -1;
    const row = make('div','tree-row'+(model!.isHidden(node.id) ? ' tree-hidden' : ''));
    row.style.setProperty('--depth',String(depth));
    if (node.kind === 'group' && node.children.length) {
      const open = expanded.has(node.id); entry.setAttribute('aria-expanded',String(open));
      const disclosure = make('button','tree-disclosure',open ? '▾' : '▸'); disclosure.type = 'button'; disclosure.tabIndex = -1;
      disclosure.setAttribute('aria-label',(open ? 'Collapse ' : 'Expand ')+node.name);
      disclosure.addEventListener('click',event => {
        event.stopPropagation();
        if (expanded.has(node.id)) expanded.delete(node.id); else expanded.add(node.id);
        focused = node.id; renderTree(); rows.get(node.id)?.focus({preventScroll:true});
      });
      row.append(disclosure);
    } else row.append(make('span','tree-spacer'));
    const icon = make('span','tree-icon '+(node.kind === 'path' ? 'path' : node.component ? 'component' : 'group')); icon.setAttribute('aria-hidden','true');
    const label = make('span','tree-label',node.name); label.title = node.name; row.append(icon,label);
    if (model!.bindings.has(node.id)) {
      const badge = make('span','binding-tag','rigid'); badge.setAttribute('aria-hidden','true');
      badge.title = 'Direct rigid attachment'; row.append(badge);
    }
    if (model!.weightedBindings.has(node.id)) {
      const badge = make('span','binding-tag','weighted'); badge.setAttribute('aria-hidden','true');
      badge.title = 'Automatic weighted deformation'; row.append(badge);
    }
    if (node.id !== model!.scene.root.id) {
      row.draggable = model!.mode === 'setup';
      const visible = layerAction((node.visible ? 'Hide ' : 'Show ')+node.name,'visibility',node.visible);
      visible.addEventListener('click',event => {
        event.stopPropagation(); runCommand(node.visible ? 'Layer hidden.' : 'Layer shown.',doc => doc.setVisible(node.id,!node.visible));
      });
      const lock = layerAction((node.locked ? 'Unlock ' : 'Lock ')+node.name,'lock',node.locked);
      lock.addEventListener('click',event => {
        event.stopPropagation(); runCommand(node.locked ? 'Layer unlocked.' : 'Layer locked.',doc => doc.setLocked(node.id,!node.locked));
      });
      visible.disabled = model!.mode !== 'setup'; lock.disabled = model!.mode !== 'setup';
      if (model!.isLocked(node.id)) row.classList.add('tree-locked');
      row.append(visible,lock);
    }
    entry.append(row); rows.set(node.id,entry);
    if (node.kind === 'group' && expanded.has(node.id)) {
      const children = make('div','tree-children'); children.setAttribute('role','group');
      for (const child of node.children) children.append(item(child,depth+1));
      entry.append(children);
    }
    return entry;
  }
  hierarchy.replaceChildren(item(model.scene.root,0));
  if (!focused || !rows.has(focused)) { focused = model.scene.root.id; rows.get(focused)!.tabIndex = 0; }
  if (active && rows.has(active)) rows.get(active)!.focus({preventScroll:true});
}
hierarchy.addEventListener('click',event => {
  const row = (event.target as Element).closest<HTMLElement>('[role="treeitem"]');
  if (row?.dataset.nodeId) selectNode(row.dataset.nodeId,event.shiftKey || event.ctrlKey || event.metaKey ? 'toggle' : 'replace',true);
},{signal});
// Drag a layer row to restack it among its siblings; rows inside other groups resolve to their nearest sibling group.
let draggedLayer: string | null = null;
const clearDrop = () => { for (const row of rows.values()) delete row.dataset.drop; };
function dropTarget(event: DragEvent): {id:string;after:boolean} | null {
  if (!model || draggedLayer === null || !model.nodes.has(draggedLayer)) return null;
  const home = model.parentId(draggedLayer);
  let id: string|null|undefined = (event.target as Element).closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId;
  // Empty space below the list means last, for layers directly on the artboard.
  if (!id && home === model.scene.root.id) id = model.scene.root.children.at(-1)!.id;
  while (id && model.parentId(id) !== home) id = model.parentId(id);
  const box = id ? rows.get(id)?.getBoundingClientRect() : undefined;
  return id && box ? {id,after:event.clientY > box.top+box.height/2} : null;
}
hierarchy.addEventListener('dragstart',event => {
  const id = (event.target as Element).closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId;
  if (!id || !model || !event.dataTransfer) return;
  draggedLayer = id;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain',model.nodes.get(id)!.name);
},{signal});
hierarchy.addEventListener('dragover',event => {
  if (draggedLayer === null) return;
  event.preventDefault(); clearDrop();
  // Always accept: browsers send no drop event for a refused one, and the drop explains why nothing moved.
  const target = dropTarget(event);
  event.dataTransfer!.dropEffect = 'move';
  if (target && target.id !== draggedLayer) rows.get(target.id)!.dataset.drop = target.after ? 'after' : 'before';
},{signal});
hierarchy.addEventListener('dragleave',event => { if (!hierarchy.contains(event.relatedTarget as Node|null)) clearDrop(); },{signal});
hierarchy.addEventListener('drop',event => {
  const id = draggedLayer,target = dropTarget(event);
  if (id === null) return;
  event.preventDefault(); clearDrop();
  if (!target) status.textContent = 'Layers can be reordered only within their own group.';
  else if (target.id !== id) runCommand('Layers reordered.',doc => doc.moveBeside(id,target.id,target.after));
},{signal});
hierarchy.addEventListener('dragend',() => { draggedLayer = null; clearDrop(); },{signal});
hierarchy.addEventListener('keydown',event => {
  if (!model || (event.target as Element).closest('button,input')) return;
  const id = (event.target as Element).closest<HTMLElement>('[role="treeitem"]')?.dataset.nodeId;
  if (!id || !model.nodes.has(id)) return;
  const node = model.nodes.get(id)!,ordered = [...rows.keys()],index = ordered.indexOf(id);
  let target: string | undefined;
  switch (event.key) {
    case 'ArrowDown': target = ordered[Math.min(ordered.length-1,index+1)]; break;
    case 'ArrowUp': target = ordered[Math.max(0,index-1)]; break;
    case 'Home': target = ordered[0]; break;
    case 'End': target = ordered.at(-1); break;
    case 'ArrowRight':
      if (node.kind === 'group' && node.children.length) {
        if (!expanded.has(id)) { expanded.add(id); renderTree(); rows.get(id)?.focus({preventScroll:true}); }
        else target = node.children[0]!.id;
      }
      break;
    case 'ArrowLeft':
      if (node.kind === 'group' && expanded.has(id)) { expanded.delete(id); renderTree(); rows.get(id)?.focus({preventScroll:true}); }
      else target = model.parentId(id) ?? undefined;
      break;
    case 'Enter': case ' ': target = id; break;
    default: return;
  }
  event.preventDefault(); event.stopPropagation();
  if (target) selectNode(target,event.shiftKey ? 'extend' : 'replace',true);
},{signal});

function section(title: string): HTMLElement {
  const result = make('section','inspector-section'); result.append(make('h3','',title)); return result;
}
function properties(fields: readonly (readonly [string,string|HTMLElement])[]): HTMLElement {
  const result = make('dl','properties');
  for (const [label,value] of fields) {
    const detail = make('dd'); if (typeof value === 'string') detail.textContent = value; else detail.append(value);
    result.append(make('dt','',label),detail);
  }
  return result;
}
function paintValue(paint: string|null): HTMLElement {
  const result = make('span','paint-value'),swatch = make('span','paint-swatch');
  if (paint !== null) swatch.style.backgroundColor = paint;
  swatch.setAttribute('aria-hidden','true'); result.append(swatch,make('span','',paint ?? 'None')); return result;
}
function around(bounds: SelectionBounds,delta: Affine): Affine {
  const x = bounds.x+bounds.width/2,y = bounds.y+bounds.height/2;
  return multiply(multiply(transform(x,y),delta),transform(-x,-y));
}
/** What happened to the skeleton during an artwork transform, when it matters. */
function skeletonNote(delta: Affine): string {
  if (!model || !moveSkeleton || delta.every((value,index) => value === IDENTITY[index]) || !model.followingSkeletons().length) return '';
  return similarityScale(delta) === null ? ' The skeleton stayed, because bones cannot be stretched, so its animation may no longer fit.' : ' Its skeleton moved with it.';
}
function beginField(input: HTMLInputElement,field: TransformField): void {
  if (!model || !model.canEditSelection() || stageGesture) return;
  finishField(); finishNudge();
  const bounds = stage.selectionBounds(); if (!bounds) return;
  try {
    model.beginGesture(field === 'rotation' ? 'Rotate artwork' : field.startsWith('scale') ? 'Scale artwork' : 'Move artwork',moveSkeleton);
    fieldGesture = {input,field,bounds,valid:true,delta:IDENTITY};
  } catch (error) { showError(error); }
}
function previewField(): void {
  if (!fieldGesture || !model) return;
  const {input,field,bounds} = fieldGesture,value = input.valueAsNumber;
  // Negative percentages mirror; only zero would collapse the artwork.
  fieldGesture.valid = input.value.trim() !== '' && Number.isFinite(value) && (!field.startsWith('scale') || value !== 0);
  input.setAttribute('aria-invalid',String(!fieldGesture.valid)); if (!fieldGesture.valid) return;
  let delta = IDENTITY;
  // A retyped displayed (rounded) coordinate is an exact no-op, not a sub-unit move that clears redo.
  if (field === 'x') delta = value === Number(bounds.x.toFixed(5)) ? IDENTITY : transform(value-bounds.x,0);
  else if (field === 'y') delta = value === Number(bounds.y.toFixed(5)) ? IDENTITY : transform(0,value-bounds.y);
  else if (field === 'rotation') delta = around(bounds,transform(0,0,(value%360)*Math.PI/180));
  else delta = around(bounds,transform(0,0,0,field === 'scale-x' ? value/100 : 1,field === 'scale-y' ? value/100 : 1));
  fieldGesture.delta = delta;
  try { model.previewTransform(delta); refreshScene(); }
  catch (error) { model.cancelGesture(); fieldGesture = null; refreshDocument(); showError(error); }
}
function finishField(cancel = false): void {
  if (!fieldGesture || !model) return;
  const current = fieldGesture; fieldGesture = null;
  try {
    const followed = current.valid && !cancel ? skeletonNote(current.delta) : '';
    if (cancel || !current.valid) model.cancelGesture(); else model.commitGesture();
    refreshScene(); updateActions(); syncInspectorTransforms();
    status.textContent = cancel ? 'Transform cancelled.' : current.valid ? 'Transform applied.'+followed
      : current.field.startsWith('scale') ? 'Scale must be a number other than 0%. Use −100 to flip. Previous size kept.' : 'Enter a number. Previous value kept.';
  } catch (error) { model.cancelGesture(); refreshDocument(); showError(error); }
}
function syncInspectorTransforms(): void {
  if (!model) return;
  const bounds = stage.selectionBounds();
  for (const [field,value] of [['x',bounds?.x],['y',bounds?.y],['rotation',0],['scale-x',100],['scale-y',100]] as const) {
    const input = document.getElementById('edit-'+field) as HTMLInputElement|null;
    if (input && value !== undefined) { input.value = String(Number(value.toFixed(5))); input.removeAttribute('aria-invalid'); }
  }
  if (model.selection.length === 1) {
    const node = model.nodes.get(model.selection[0]!)!;
    inspector.querySelectorAll('.matrix-value').forEach((field,index) => {
      if (field.lastElementChild) field.lastElementChild.textContent = format(node.transform[index]!);
    });
  }
}

function transformInput(field: TransformField,label: string,value: number|undefined,disabled: boolean): HTMLElement {
  const wrapper = make('label','edit-field',label),input = make('input'); input.type = 'number';
  input.id = 'edit-'+field; input.setAttribute('aria-label',label);
  input.value = value === undefined ? '' : String(Number(value.toFixed(5)));
  if (value === undefined) input.placeholder = 'Not visible';
  // Scale fields are percentages, so a whole unit per step suits every transform field.
  input.step = 'any'; input.dataset.scrubStep = '1';
  if (field.startsWith('scale')) input.min = '0.01'; input.disabled = disabled;
  input.addEventListener('focus',() => beginField(input,field));
  input.addEventListener('input',() => { if (!fieldGesture) beginField(input,field); previewField(); });
  input.addEventListener('blur',() => finishField());
  input.addEventListener('keydown',event => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation(); finishField(event.key === 'Escape'); document.getElementById('stage')?.focus();
  });
  wrapper.append(input); return wrapper;
}
let inspectorContext = '';
function renderInspector(): void {
  poseControls.render();
  const context = JSON.stringify([activeBoardId,activeTool,model?.mode,model?.animating,model?.selection,model?.rigSelection?.id]);
  if (context !== inspectorContext) { inspector.scrollTop = 0; inspectorContext = context; }
  if (model?.animating) {
    const bone = model.rig.bones.find(candidate => candidate.id === model!.rigSelection?.id);
    const node = model.selection.length === 1 ? model.nodes.get(model.selection[0]!) : null;
    const panel = section('Animation target'),name = make('h3','',bone?.name ?? node?.name ?? 'Nothing selected');
    name.id = 'selection-name';
    panel.append(name);
    if (!bone && model.selection.length > 1) {
      name.textContent = model.selection.length+' layers selected';
      panel.append(make('p','selection-note','Keys and typed values apply to every selected layer.'));
    }
    panel.append(make('p','selection-note','Auto-key records what you change. A first change after frame 0 also records the start position. A single key holds its value. With Auto-key off, use Key transform to keep a preview.'));
    const limb = bone && ikLimbOf(model.rig,bone.id);
    if (limb) {
      const target = model.rig.bones.find(candidate => candidate.id === limb.ik!.targetId)!;
      panel.append(make('p','selection-note',(target.id === bone.id ? 'This IK target moves its limb. Key its X and Y.'
        : 'IK moves this bone. Animate X and Y of “'+target.name+'” instead of its rotation.')
        +(limb.id === bone.id ? ' Key the IK blend channel to switch between IK (1) and rotation keys (0).'
          : ' To switch to rotation keys, key IK blend on “'+limb.name+'”.')));
    }
    if (node || bone) panel.append(make('p','selection-note','Local X and Y are translations relative to the parent, not artboard positions. Moving this in Setup moves its keys along.'));
    inspector.replaceChildren(panel,...shapeControls.inspector());
    return;
  }
  const correction = weightControls.inspector();
  if (correction && weightControls.posedPreview) { inspector.replaceChildren(correction); return; }
  const boneInspector = rigControls.inspector();
  if (boneInspector) {
    inspector.replaceChildren(...(correction && activeTool === 'weights' ? [correction,boneInspector] : [boneInspector,...(correction ? [correction] : [])]));
    return;
  }
  if (!model || !model.selection.length) {
    const empty = make('div','inspector-empty'),heading = make('h3','','Nothing selected'); heading.id = 'selection-name';
    empty.append(make('div','selection-symbol'),heading,make('p','','Select artwork or layers. Shift / Ctrl / Cmd-click adds to the selection.'));
    inspector.replaceChildren(empty,...(correction ? [correction] : [])); return;
  }
  const selected = model.selection,node = model.nodes.get(selected[0]!)!,single = selected.length === 1;
  const artboard = single && node.id === model.scene.root.id,editable = model.canEditSelection();
  const identity = make('section','inspector-section'),heading = make('div','selection-heading');
  const name = make('h3','',single ? node.name : selected.length+' layers selected'); name.id = 'selection-name';
  heading.append(name,make('span','node-kind',artboard ? 'Artboard' : single ? node.kind === 'group' ? node.component ? 'Component' : 'Group' : node.sourceKind : 'Multiple'));
  identity.append(heading);
  if (single) {
    const label = make('label','edit-field','Layer name'),rename = make('input'); rename.type = 'text'; rename.id = 'rename-node';
    rename.value = node.name; rename.setAttribute('aria-label','Layer name'); rename.disabled = !model.canRename(node.id);
    const commit = () => {
      if (!model || rename.value === model.nodes.get(node.id)?.name) return;
      try {
        if (!model.rename(node.id,rename.value)) return;
        const updated = model.nodes.get(node.id)!;
        name.textContent = updated.name; rename.value = updated.name;
        const row = rows.get(node.id); row?.setAttribute('aria-label',updated.name);
        const label = row?.querySelector<HTMLElement>(':scope > .tree-row .tree-label');
        if (label) { label.textContent = updated.name; label.title = updated.name; }
        const buttons = row?.querySelectorAll<HTMLButtonElement>(':scope > .tree-row button');
        buttons?.forEach(button => {
          const previous = button.getAttribute('aria-label')!;
          const prefix = previous.slice(0,previous.indexOf(' ')+1);
          button.setAttribute('aria-label',prefix+updated.name); button.title = prefix+updated.name;
        });
        updateActions(); status.textContent = 'Layer renamed.';
      } catch (error) { rename.value = model.nodes.get(node.id)!.name; showError(error); }
    };
    rename.addEventListener('change',commit);
    rename.addEventListener('keydown',event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault(); event.stopPropagation();
      if (event.key === 'Enter') commit(); else rename.value = model!.nodes.get(node.id)!.name;
      // Back to the layer's row: on the stage the next arrow key would move the artwork.
      const row = rows.get(node.id); row?.focus({preventScroll:true});
      if (document.activeElement !== row) element('stage').focus();
    });
    label.append(rename); identity.append(label);
  }
  identity.append(make('p','selection-note',editable ? 'Edit the selection in artboard coordinates.'
    : artboard ? 'Artboard context; select artwork to edit.'
      : model.mode === 'pose' ? 'Pose preview is read-only. Switch to Setup to edit or bind artwork.'
        : 'Hidden or locked content is protected. Use the layer controls to show or unlock it.'));
  const placement = section(artboard ? 'Artboard' : 'Transform selection'),bounds = stage.selectionBounds();
  if (artboard) placement.append(properties([['Width',format(model.scene.width)],['Height',format(model.scene.height)],['Scaling',model.scene.preserveAspectRatio]]));
  else {
    const grid = make('div','edit-grid'),disabled = !editable || bounds === null;
    grid.append(transformInput('x','Artboard X',bounds?.x,disabled),transformInput('y','Artboard Y',bounds?.y,disabled),
      transformInput('rotation','Rotate by degrees',0,disabled),transformInput('scale-x','Scale X percent',100,disabled),
      transformInput('scale-y','Scale Y percent',100,disabled));
    placement.append(grid,make('p','selection-note',bounds
      ? 'Rotation and scale use the selection center. Enter / blur applies; Escape cancels.'
      : 'Show this artwork to obtain stage bounds. Hidden artwork is not editable.'));
    if (editable && model.followingSkeletons().length) {
      const follow = make('label','selection-note'),toggle = make('input');
      toggle.type = 'checkbox'; toggle.id = 'move-skeleton'; toggle.checked = moveSkeleton;
      toggle.addEventListener('change',() => { moveSkeleton = toggle.checked; });
      follow.title = 'Turn off to adjust the artwork against its bones';
      follow.append(toggle,' Move its skeleton too'); placement.append(follow);
    }
  }
  const binding = bindingControls.inspector();
  const controls = [...(single ? componentControls.inspector(node,editable) : []),...(binding ? [binding] : []),...(correction && model.rig.bones.length ? [correction] : [])];
  if (!single) { inspector.replaceChildren(identity,placement,...controls); return; }
  const matrix = section('Local matrix'),grid = make('div','matrix-grid');
  for (const [index,label] of ['a','b','c','d','x','y'].entries()) {
    const field = make('div','matrix-value'); field.append(make('span','',label),make('span','',format(node.transform[index]!))); grid.append(field);
  }
  matrix.append(grid);
  const appearance = section('Appearance'); appearance.append(properties([
    ['Fill',paintValue(node.paint.fill)],['Fill rule',node.paint.fillRule],['Fill opacity',format(node.paint.fillOpacity*100)+'%'],
    ['Stroke',paintValue(node.paint.stroke)],['Stroke width',format(node.paint.strokeWidth)],['Opacity',format(node.opacity*100)+'%'],
    ['Visibility',model.isHidden(node.id) ? 'Hidden' : 'Shown'],['Lock',model.isLocked(node.id) ? 'Locked' : 'Unlocked'],
    ['Local clip',node.clipPath === null ? 'None' : model.scene.clipPaths.find(clip => clip.id === node.clipPath)!.sourceId],
  ]));
  const source = section('Source details'); source.append(properties([['Source ID',node.sourceId || 'None'],['Scene ID',node.id],
    [node.kind === 'path' ? 'Commands' : 'Children',String(node.kind === 'path' ? node.commands.length : node.children.length)]]));
  const advanced = make('details');
  advanced.append(make('summary','','Advanced transform and source'),matrix,source);
  const points = pathControls.inspector();
  inspector.replaceChildren(identity,...(activeTool === 'points' ? [...points,placement] : [placement,...points]),...controls,appearance,advanced);
}
function nudgeTimeline(phase: 'start'|'preview'|'commit'|'cancel',bone: RigSelection|null,delta: Affine): boolean {
  return bone ? timeline.boneGesture(phase,bone,{kind:'delta',delta}) : timeline.artworkGesture(phase,delta);
}
function finishNudge(cancel = false): void {
  if (!nudge || !model) return;
  const {animate,bone,x,y,points} = nudge; nudge = null;
  if (points) { pathControls.end(cancel); return; }
  if (animate) {
    // The timeline refreshes the document and reports its own errors.
    if (nudgeTimeline(cancel ? 'cancel' : 'commit',bone,transform(x,y)) && !cancel) {
      status.textContent = (bone ? 'Bone' : 'Artwork')+(timeline.previewClip ? ' nudged in the preview. Key transform to keep it.' : ' nudged and keyed.');
    }
    return;
  }
  if (cancel) model.cancelGesture(); else model.commitGesture(); refreshDocument();
  if (!cancel) status.textContent = bone ? 'Bone nudged.' : 'Artwork nudged.';
}
function setTool(value: EditorTool): void {
  if (weightGesture) stage.setTool(value);
  if (stageGesture || boneGesture) return;
  if (value === 'bone' && (!model || model.mode !== 'setup')) { status.textContent = 'Draw bones in Setup mode after importing artwork.'; return; }
  if (model?.animating && value === 'weights') { status.textContent = 'Return to Setup to correct weights.'; return; }
  if (value === 'points' && (!model || model.mode !== 'setup' || model.animating)) { status.textContent = 'Switch to Setup to edit points.'; return; }
  if (value === 'weights' && !model?.weightedBindings.size) { status.textContent = 'Bind artwork with weights before correcting it.'; return; }
  finishField(); finishNudge(); rigControls.finishGesture();
  if (value === 'bone') rigVisible = true;
  showTool(value);
  rigControls.render();
  if (value === 'weights') weightControls.activate();
  refreshScene(); renderInspector(); updateActions(); renderArtboards();
}
function showTool(value: EditorTool): void {
  if (value !== 'weights') weightControls.stopPosedPreview();
  activeTool = value; stage.setTool(value);
  for (const tool of ['select','pan','rotate','scale','points','bone','weights']) element('tool-'+tool).setAttribute('aria-pressed',String(value === tool));
  element('tool-hint').textContent = value === 'bone' ? 'Draw bones · Drag a root; a selected bone continues the chain'
    : value === 'weights' ? 'Weights · Select vertices or paint the selected bone influence'
    : value === 'points' ? 'Points · Click a shape, then drag its points · Double-click the outline to add one'
    : value === 'pan' ? 'Hand · Drag to pan without editing'
    : value === 'rotate' ? 'Rotate · Drag selection or rotation handle' : value === 'scale' ? 'Scale · Drag selection or corner handle'
      : 'Select / move · Shift / Ctrl / Cmd-click adds layers';
}
element('timeline-locate').addEventListener('click',() => {
  timeline.pause();
  if (!model) return;
  const hidden = model.selection.filter(id => {
    for (let node: string | null | undefined = id; node; node = model!.parentId(node)) if (!model!.nodes.get(node)!.visible) return true;
    return false;
  });
  if (hidden.length === model.selection.length) {
    status.textContent = '“'+model.nodes.get(hidden[0]!)!.name+'” is hidden. Show it from Layers in Setup to locate it.';
    return;
  }
  status.textContent = stage.locateSelection()
    ? 'Selection framed. Offboard artwork is ghosted until you change selection or fit the artboard (F).' : 'Selection framed. Press F to fit the artboard.';
},{signal});
element('timeline-channel-jump').addEventListener('click',() => {
  element('timeline-property').closest('.timeline-side')!.scrollIntoView({block:'start'});
  element('timeline-property').focus({preventScroll:true});
},{signal});
element('timeline-return').addEventListener('click',() => {
  element('timeline-return').closest<HTMLElement>('.timeline-content')!.scrollTop = 0;
  element('timeline-play').focus({preventScroll:true});
},{signal});
const collapseTimeline = element<HTMLButtonElement>('timeline-collapse');
collapseTimeline.addEventListener('click',() => {
  const panel = element('timeline-editor');
  panel.hidden = !panel.hidden;
  element('timeline-graph-toggle').hidden = panel.hidden;
  collapseTimeline.textContent = panel.hidden ? 'Expand' : 'Collapse';
  collapseTimeline.setAttribute('aria-expanded',String(!panel.hidden));
},{signal});
for (const tool of ['select','pan','rotate','scale','points','bone','weights'] as const) element('tool-'+tool).addEventListener('click',() => setTool(tool),{signal});
element('zoom-fit').addEventListener('click',() => stage.fit(),{signal});
element('toggle-mesh').addEventListener('click',() => {
  const button = element('toggle-mesh'),visible = button.getAttribute('aria-pressed') !== 'true';
  button.setAttribute('aria-pressed',String(visible));
  button.textContent = visible ? 'Hide mesh' : 'Show mesh';
  stage.setMeshVisible(visible);
},{signal});
element('zoom-in').addEventListener('click',() => stage.zoomBy(1.25),{signal});
element('zoom-out').addEventListener('click',() => stage.zoomBy(0.8),{signal});
artboardButton.addEventListener('click',() => { if (model) selectNode(model.scene.root.id); },{signal});
for (const [id,label,command] of [
  ['group','Layers grouped.',(doc:ArtworkDocument) => doc.group()],['ungroup','Layers ungrouped.',(doc:ArtworkDocument) => doc.ungroup()],
  ['bring-forward','Brought forward.',(doc:ArtworkDocument) => doc.reorder('forward')],
  ['send-backward','Sent backward.',(doc:ArtworkDocument) => doc.reorder('backward')],
] as const) element(id).addEventListener('click',() => { runCommand(label,command); },{signal});
element('undo').addEventListener('click',() => { void historyCommand(false); },{signal});
element('redo').addEventListener('click',() => { void historyCommand(true); },{signal});
element('duplicate').addEventListener('click',duplicateLayers,{signal});
element('delete').addEventListener('click',deleteLayers,{signal});
window.addEventListener('keydown',event => {
  // Every editor <dialog> is modal: shortcuts must not edit the document behind it, and Escape must reach the dialog.
  if (event.defaultPrevented || fileBusy || document.querySelector('dialog[open]')) return;
  const target = event.target as Element;
  const key = event.key.toLowerCase(),modifier = event.ctrlKey || event.metaKey;
  if (modifier && !event.altKey && !event.shiftKey && key === 's') {
    event.preventDefault();
    if (!event.repeat && model) {
      if (target instanceof HTMLInputElement) target.blur();
      saveProjectButton.click();
    }
    return;
  }
  if (target.closest('input,textarea,select,[contenteditable="true"]')) return;
  // An Animate nudge is itself a timeline gesture; held arrows and Escape must keep reaching it.
  if ((stageGesture || boneGesture || weightGesture) && !nudge) return;
  if (modifier && !event.altKey) {
    if (key === 'z') historyCommand(event.shiftKey);
    else if (key === 'a' && !event.shiftKey) { if (activeTool === 'points') pathControls.selectAll(); else selectAllLayers(); }
    else if (key === 'y') historyCommand(true);
    else if (key === 'd') duplicateLayers();
    else if (key === 'g') runCommand(event.shiftKey ? 'Layers ungrouped.' : 'Layers grouped.',doc => event.shiftKey ? doc.ungroup() : doc.group());
    else if (event.code === 'BracketRight' || event.code === 'BracketLeft') runCommand('Layers reordered.',doc => doc.reorder(event.code === 'BracketRight' ? event.shiftKey ? 'front' : 'forward' : event.shiftKey ? 'back' : 'backward'));
    else return;
    event.preventDefault(); return;
  }
  if (modifier || event.altKey) return;
  // Arrows nudge only from the stage or an unfocused page, never from toolbar buttons or separators.
  if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)
    && (target === document.body || target === document.documentElement || target.closest('#stage'))) {
    if (!model || weightControls.posedPreview) return;
    const points = nudge ? nudge.points : activeTool === 'points';
    if (points && !nudge) {
      event.preventDefault();
      if (!pathControls.begin(null)) { status.textContent = 'Select points to nudge them.'; return; }
      nudge = {x:0,y:0,keys:new Set(),animate:false,bone:null,points};
    }
    const bone = nudge ? nudge.bone : model.rigSelection;
    if (!bone && (model.animating ? !model.selection.length : !model.canEditSelection())) return;
    event.preventDefault();
    if (bone && !rigVisible) { status.textContent = 'Show the skeleton to edit bones.'; return; }
    try {
      if (!nudge) {
        const animate = model.animating;
        if (animate) { if (!nudgeTimeline('start',bone,transform(0,0))) return; }
        else if (bone) { rigControls.finishGesture(); model.beginBoneGesture(bone.id,'Nudge bone'); }
        else model.beginGesture('Nudge artwork',moveSkeleton);
        nudge = {x:0,y:0,keys:new Set(),animate,bone,points};
      }
      nudge.keys.add(event.key);
      const step = event.shiftKey ? 10 : 1;
      nudge.x += event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      nudge.y += event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      const delta = transform(nudge.x,nudge.y);
      if (points) pathControls.move(nudge.x,nudge.y,false);
      else if (nudge.animate) { if (!nudgeTimeline('preview',nudge.bone,delta)) nudge = null; }
      else { if (nudge.bone) model.previewBone({kind:'delta',delta}); else model.previewTransform(delta); refreshScene(); }
    } catch (error) { finishNudge(true); showError(error); }
    return;
  }
  switch (key) {
    case 'v': setTool('select'); break;
    case 'h': setTool('pan'); break;
    case 'p': setTool('points'); break;
    case 'b': setTool('bone'); break;
    case 'w': setTool('weights'); break;
    case 'r': setTool('rotate'); break;
    case 's': setTool('scale'); break;
    case 'f': if (event.shiftKey) element('focus-canvas').click(); else if (model) stage.fit(); break;
    case 'escape': if (nudge) finishNudge(true); else if (activeTool === 'points') { if (!pathControls.clear()) setTool('select'); } else { if (model?.animating) timeline.discardStagePreview(); selectNode(null); } break;
    case 'delete': case 'backspace':
      if (activeTool === 'points') pathControls.remove();
      else if (model?.rigSelection) {
        if (rigVisible) runCommand(boneDeletionNote(model,model.rigSelection.id),doc => doc.deleteBone(doc.rigSelection!.id));
        else status.textContent = 'Show the skeleton to edit bones.';
      }
      else deleteLayers();
      break;
    case '?': showShortcuts(); break;
    case 'f2': { const rename = document.getElementById(model?.rigSelection ? 'bone-name' : 'rename-node') as HTMLInputElement|null; rename?.focus(); rename?.select(); break; }
    default: if (!model?.animating || !timeline.stepPlayhead(event)) return;
  }
  event.preventDefault();
},{signal});
window.addEventListener('keyup',event => { if (nudge) { nudge.keys.delete(event.key); if (!nudge.keys.size) finishNudge(); } },{signal});
window.addEventListener('blur',() => { finishNudge(); spaceTap = null; },{signal});
// On the canvas, holding Space pans; a quick tap plays or pauses. A pointer press or a long hold is never a tap.
let spaceTap: number | null = null;
window.addEventListener('keydown',event => {
  const target = event.target as Element;
  if (event.code !== 'Space' || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
  // In a list the focused row is already selected, so Space is free to play; Enter still selects.
  const row = !target.closest('button,input') && target.closest('[role="treeitem"]');
  spaceTap = model?.animating && !fileBusy && !stageGesture && !document.querySelector('dialog[open]') &&
    (row || target === document.body || target === document.documentElement || target.closest('#stage')) ? performance.now() : null;
  if (row && spaceTap !== null) { event.preventDefault(); event.stopPropagation(); }
},{signal,capture:true});
document.addEventListener('pointerdown',() => { spaceTap = null; },{signal,capture:true});
window.addEventListener('keyup',event => {
  if (event.code !== 'Space' || spaceTap === null) return;
  const quick = performance.now()-spaceTap < 400; spaceTap = null;
  if (quick && model?.animating) timeline.playPause();
},{signal});
// A control clicked with the mouse gives its focus back, so Space never repeats it (a second Undo, say).
// Keyboard users keep focus where it is, and dialogs and menus manage their own.
let pointerInput = false;
window.addEventListener('pointerdown',() => { pointerInput = true; },{signal,capture:true});
window.addEventListener('keydown',() => { pointerInput = false; },{signal,capture:true});
function releaseFocus(event: Event): void {
  const active = document.activeElement;
  if (!pointerInput || !(active instanceof HTMLElement) || active.closest('dialog,[popover]')) return;
  if (!active.matches(event.type === 'change' ? 'select,input[type="range"]' : 'button,summary,input:is([type="checkbox"],[type="radio"],[type="range"])')) return;
  const path = event.composedPath();
  if (!path.includes(active) && !path.some(node => node instanceof HTMLLabelElement && node.control === active)) return;
  const panel = active.closest<HTMLElement>('#timeline-panel');
  if (panel) panel.focus({preventScroll:true}); else active.blur();
}
window.addEventListener('click',releaseFocus,{signal});
window.addEventListener('change',releaseFocus,{signal});

function selectAllLayers(): void {
  if (!model || weightControls.posedPreview) return;
  const layers = model.scene.root.children;
  if (!layers.length) { status.textContent = 'This artboard has no layers.'; return; }
  selectNode(null);
  model.select(layers.map(layer => layer.id)); focused = layers.at(-1)!.id;
  refreshDocument();
  status.textContent = layers.length === 1 ? 'Selected '+layers[0]!.name : layers.length+' layers selected';
}
/** Deleting a whole character leaves its skeleton for replacement artwork; select it so another Delete clears it too. */
function deleteLayers(): void { removeLayers(model?.selectionHasKeys ? 'Artwork deleted with its keys.' : 'Artwork deleted.'); }
/** Artboard sizes converted from millimetres and other units have endless decimals; the exact size stays in the scene. */
const sizeText = (value: number): string => String(Number(value.toFixed(3)) || value);
function removeLayers(label: string): boolean {
  const skeletons = model?.followingSkeletons() ?? [];
  if (!runCommand(label,doc => doc.remove())) return false;
  if (!skeletons.length) return true;
  const which = skeletons.length === 1 ? ' Its skeleton is still here' : ' Its '+skeletons.length+' skeletons are still here';
  if (rigVisible) {
    model!.selectBone({id:skeletons[0]!,part:'bone'}); refreshDocument();
    status.textContent = label+which+(skeletons.length === 1 ? ' and selected' : '; the first is selected')+'. Press Delete to remove it too.';
  } else status.textContent = label+which+', hidden.';
  return true;
}
/** Placed artwork lands where the user is looking. Art drawn on a canvas of the artboard's own size already lines up. */
function centeredInView(scene: SvgScene): SvgScene {
  if (!model || (scene.width === model.scene.width && scene.height === model.scene.height)) return scene;
  const {x,y} = stage.viewCenter;
  return {...scene,root:{...scene.root,transform:multiply([1,0,0,1,Math.round(x-scene.width/2),Math.round(y-scene.height/2)],scene.root.transform)}};
}
const ownSkeleton = (layers: number): string => layers === 1 ? ' with its own skeleton' : ' with their own skeleton';
function duplicateLayers(): void {
  const bones = model?.rig.bones.length;
  if (runCommand('Artwork duplicated.',doc => doc.duplicate()) && model!.rig.bones.length !== bones) status.textContent = 'Artwork duplicated'+ownSkeleton(topSelection().length)+'.';
}
const textTarget = (event: Event) => (event.target as Element).closest?.('input:not([type="range"],[type="checkbox"],[type="radio"]),textarea,select,[contenteditable="true"]')
  || document.querySelector('dialog[open]') || fileBusy;
function copyToClipboard(event: ClipboardEvent): void {
  if (!model || !event.clipboardData || textTarget(event) || String(getSelection() ?? '')) return;
  const cut = event.type === 'cut';
  const keys = document.activeElement?.closest('#timeline-panel') ? timeline.copyKeys() : 0;
  const layers = keys ? null : model.copySelection();
  if (!keys && !layers) {
    status.textContent = model.rigSelection ? 'Bones cannot be copied. Use Copy pose to reuse a pose.' : 'Select layers or keys to '+(cut ? 'cut.' : 'copy.');
    return;
  }
  event.preventDefault();
  // A refused cut (locked artwork, or outside Setup) explains itself and leaves the clipboard alone.
  if (cut && layers && !removeLayers('Cut '+layers.name+'.')) return;
  clipboard = {token:crypto.randomUUID(),layers};
  const label = keys ? keys+(keys === 1 ? ' key' : ' keys') : layers!.name;
  // Plain text survives every engine's clipboard; custom types do not.
  event.clipboardData.setData('text/plain','Rigleaf: '+label+' ['+clipboard.token+']');
  if (!cut) status.textContent = 'Copied '+label+'.';
  // A layer cut keeps the message from removeLayers.
  else if (keys) { timeline.cutKeys(); status.textContent = 'Cut '+label+'.'; }
}
document.addEventListener('copy',copyToClipboard,{signal});
document.addEventListener('cut',copyToClipboard,{signal});
document.addEventListener('paste',event => {
  if (stageGesture || boneGesture || weightGesture) return;
  const text = event.clipboardData?.getData('text/plain') ?? '';
  // Some WebKit builds drop page-written clipboard text; an empty clipboard then still means our own last copy.
  const token = text === '' ? clipboard?.token : /^Rigleaf: [\s\S]*\[([0-9a-f-]{36})\]$/.exec(text)?.[1];
  if (textTarget(event)) {
    // Copied layers or keys mean nothing as a number, so right after typing a frame they still paste there.
    const field = event.target as HTMLElement;
    if (!token || !field.matches('input[type="number"]') || document.querySelector('dialog[open]') || fileBusy) return;
    field.blur(); field.focus(); // Applies a number typed without Enter.
  }
  if (!token) {
    if (!/^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/.test(text)) { status.textContent = 'Nothing to paste. Copy layers, keys or SVG markup first.'; return; }
    event.preventDefault();
    void importFile(new File([text],'Pasted artwork.svg',{type:'image/svg+xml'}));
    return;
  }
  event.preventDefault();
  if (!clipboard || clipboard.token !== token) { status.textContent = 'That was copied in another Rigleaf window. Copy it in this window to paste it.'; return; }
  const {layers} = clipboard;
  if (!layers) { timeline.pasteKeys(); return; }
  const placedInCopy = (node: SceneNode,copied: boolean): boolean => {
    const inside = copied || layers.ids.includes(node.id);
    return node.kind === 'group' && (node.component ? inside : node.children.some(child => placedInCopy(child,inside)));
  };
  if (!workspace.artboards.some(board => board.document === layers.document) && placedInCopy(layers.scene.root,false)) {
    status.textContent = 'The copied layers show artboards of another project. Copy those artboards’ artwork instead.'; return;
  }
  let result: ReturnType<ArtworkDocument['pasteLayers']> = 'linked';
  const bones = model?.rig.bones.length;
  const covered = layers.document === model && layers.ids.every(id => model!.nodes.has(id));
  if (!runCommand('Pasted '+layers.name+'.',doc => { result = doc.pasteLayers(layers); return true; })) return;
  const pasted = 'Pasted '+layers.name+(model!.rig.bones.length !== bones ? ownSkeleton(layers.ids.length) : '');
  if (result as string === 'unrigged') status.textContent = pasted+', but not every bone attachment. To bring a skeleton along, copy every layer attached to it.';
  else status.textContent = pasted+(covered ? ' on top of the original. Drag it or use the arrow keys to move it.' : '.');
},{signal});

let dragDepth = 0;
const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
const showDrop = (visible: boolean) => { element('stage-host').toggleAttribute('data-dropping',visible); };
window.addEventListener('dragenter',event => {
  if (!carriesFiles(event)) return;
  event.preventDefault(); dragDepth++;
  showDrop(!fileBusy && !document.querySelector('dialog[open]'));
},{signal});
window.addEventListener('dragover',event => { if (carriesFiles(event)) event.preventDefault(); },{signal});
window.addEventListener('dragleave',event => { if (carriesFiles(event) && --dragDepth <= 0) { dragDepth = 0; showDrop(false); } },{signal});
window.addEventListener('drop',async event => {
  if (!carriesFiles(event)) return;
  // Always claim file drops: the browser would otherwise navigate away from unsaved work.
  event.preventDefault(); dragDepth = 0; showDrop(false);
  if (fileBusy || document.querySelector('dialog[open]')) return;
  const files = Array.from(event.dataTransfer!.files);
  const project = files.find(file => /\.json$/i.test(file.name) && !/\.rig-guide\.json$/i.test(file.name));
  const artwork = files.filter(file => /\.svg$/i.test(file.name) || file.type === 'image/svg+xml');
  if (project) await openProjectFile(project);
  else if (artwork.length) { for (const file of artwork) if (!await importFile(file)) break; }
  else status.textContent = 'Drop SVG artwork or a Rigleaf project file. Use Import guide for a .rig-guide.json skeleton.';
},{signal});
document.addEventListener('change',() => queueMicrotask(scheduleCompletedAutosave),{signal});
document.addEventListener('pointerup',() => queueMicrotask(scheduleCompletedAutosave),{signal});
document.addEventListener('click',() => queueMicrotask(scheduleCompletedAutosave),{signal});

function setFileBusy(busy: boolean): void {
  if (busy) scheduleCompletedAutosave();
  fileBusy = busy;
  element('workspace').inert = busy;
  importButton.closest('header')!.inert = busy;
  importButton.disabled = busy; openProjectButton.disabled = busy;
  saveProjectButton.disabled = busy || !model; exportButton.disabled = busy || !model;
  guideButton.disabled = busy || !model || model.mode !== 'setup' || model.hasActiveGesture;
  renderArtboards();
  if (!busy) scheduleCompletedAutosave();
}

function prepareProjectAction(): boolean {
  if (fileBusy) return false;
  if (stageGesture || boneGesture || weightGesture) {
    status.textContent = 'Finish or cancel the active gesture before opening or saving a project.';
    return false;
  }
  finishField(); finishNudge(); rigControls.finishGesture(); timeline.pause();
  return true;
}

function captureEditor(): ProjectEditor {
  if (!model) return defaultEditor();
  return {
    mode:model.animating ? 'animate' : model.mode,selection:model.selection,boneSelection:model.rigSelection,
    rigVisible,meshVisible:stage.isMeshVisible,expanded:[...expanded].filter(id => model!.nodes.get(id)?.kind === 'group'),
    camera:stage.projectCamera,timeline:timeline.projectState(),
  };
}

function rememberBoard(): void {
  const board = workspace.artboards.find(board => board.id === activeBoardId);
  if (board && board.document === model) workspace.setEditor(board,captureEditor());
}

function activateArtboard(): void {
  const board = workspace.active;
  if (!board) return;
  const next = board.document,editor = workspace.editor(board),changed = activeBoardId !== board.id || model !== next;
  if (!changed) { refreshDocument(); return; }
  timeline.pause();
  stage.setScene(next.scene);
  renderedScene = next.scene;
  model = next; activeBoardId = board.id;
  expanded.clear();
  for (const id of editor.expanded) expanded.add(id);
  focused = next.selection.at(-1) ?? next.scene.root.id;
  rigVisible = editor.rigVisible;
  showTool('select');
  stage.setMeshVisible(editor.meshVisible);
  const meshButton = element('toggle-mesh');
  meshButton.setAttribute('aria-pressed',String(editor.meshVisible));
  meshButton.textContent = editor.meshVisible ? 'Hide mesh' : 'Show mesh';
  stage.setWeightEditing(null);
  timeline.restoreProjectState(editor.timeline);
  stage.restoreCamera(editor.camera);
  refreshDocument();
  element('empty-stage').hidden = true;
  for (const id of ['zoom-fit','zoom-in','zoom-out']) element<HTMLButtonElement>(id).disabled = false;
}

function canPlace(): boolean {
  return !!workspace.active && !fileBusy && !weightControls.posedPreview && !model?.animating && model?.mode === 'setup';
}
function placeArtboard(id: string): void {
  const source = workspace.artboards.find(board => board.id === id);
  if (!source || !model) return;
  const {width,height} = source.document.scene,{x,y} = stage.viewCenter;
  const scale = Math.min(1,model.scene.width/width,model.scene.height/height);
  if (runCommand('Placed '+source.name+'. Edit that artboard to change every copy.',doc => doc.placeComponent(
    defaultComponent(source),source.name,
    [scale,0,0,scale,Math.round(x-width*scale/2),Math.round(y-height*scale/2)]))) setTool('select');
}
function renderArtboards(): void {
  const list = element<HTMLSelectElement>('artboard-list');
  const board = workspace.active;
  list.replaceChildren(...workspace.artboards.map(board => {
    const option = make('option','',board.name); option.value = board.id; return option;
  }));
  list.value = board?.id ?? ''; list.disabled = !board || fileBusy;
  stage.setBoardPreviews(workspace.artboards.map(entry => ({id:entry.id,name:entry.name,scene:entry.document.scene,
    picture:entry === board ? null : placedPicture(workspace,entry)})),board?.id ?? null);
  const place = element<HTMLSelectElement>('place-artboard'),choices = board ? placeable(workspace,board) : [];
  place.replaceChildren(new Option('Place artboard…',''),...choices.map(({id,name}) => new Option(name,id)));
  place.closest('label')!.hidden = !choices.length;
  place.disabled = !canPlace();
  const name = element<HTMLInputElement>('artboard-name');
  if (document.activeElement !== name) name.value = board?.name ?? '';
  name.disabled = !board || fileBusy;
  element<HTMLButtonElement>('add-artboard').disabled = fileBusy;
  element<HTMLButtonElement>('place-svg').disabled = !canPlace();
  element<HTMLButtonElement>('duplicate-artboard').disabled = !board || fileBusy;
  element<HTMLButtonElement>('delete-artboard').disabled = workspace.artboards.length < 2 || fileBusy;
  for (const dimension of ['width','height'] as const) {
    const input = element<HTMLInputElement>('artboard-'+dimension);
    if (document.activeElement !== input) {
      input.value = board ? sizeText(board.document.scene[dimension]) : '';
      input.removeAttribute('aria-invalid');
    }
    input.disabled = !board || fileBusy || weightControls.posedPreview;
  }
  if (document.activeElement !== projectName) projectName.value = workspace.name;
  projectName.disabled = !board || fileBusy;
  element<HTMLButtonElement>('projects-duplicate').disabled = !board || fileBusy;
  document.title = workspace.name+' · Rigleaf';
  if (!board) return;
  const scene = board.document.scene;
  element('stage-name').textContent = board.name;
  element('artboard-size').textContent = format(scene.width)+' × '+format(scene.height)+' · SVG';
  const labels = make('span'); labels.append(make('strong','',board.name),make('small','',format(scene.width)+' × '+format(scene.height)));
  const icon = make('span','artboard-icon'); icon.setAttribute('aria-hidden','true');
  artboardButton.replaceChildren(icon,labels); artboardButton.disabled = false;
}

async function historyCommand(redo: boolean): Promise<void> {
  // The latest change is an unkeyed one: undo drops that and leaves recorded history alone.
  if (!redo && timeline.revertValue()) { status.textContent = 'Typed value reverted.'; return; }
  if (timeline.hasPreview) {
    const before = model?.clips;
    if (!await timeline.resolvePreview() || !redo || before !== model?.clips) return;
  }
  if (!prepareProjectAction()) return;
  rememberBoard();
  try {
    const label = redo ? workspace.redoLabel : workspace.undoLabel,board = workspace.active?.id;
    const restoreClip = !redo && label === 'Delete clip';
    const changed = redo ? workspace.redo() : workspace.undo();
    activateArtboard();
    if (changed && restoreClip) timeline.restoreDeletedClip();
    // An edit made elsewhere brings its artboard into view; say so rather than swapping the canvas silently.
    const active = workspace.active;
    status.textContent = changed ? (redo ? 'Redo: ' : 'Undo: ')+label+(active && active.id !== board ? ' · now on artboard “'+active.name+'”.' : '.') : 'No change.';
  } catch (error) { showError(error); }
}

async function addArtboard(verb: string,action: () => void): Promise<void> {
  if (await changeArtboards(action)) status.textContent = verb+' “'+workspace.active!.name+'”.';
}
async function changeArtboards(action: () => void, navigating = true): Promise<boolean> {
  stage.cancelInteractions();
  timeline.cancelInteractions();
  if (navigating && timeline.hasPreview && !await timeline.resolvePreview()) { renderArtboards(); return false; }
  if (!prepareProjectAction()) return false;
  rememberBoard(); recoveryObsolete = true; workspaceChanging = true;
  try { action(); activateArtboard(); return true; }
  catch (error) { renderArtboards(); showError(error); return false; }
  finally { workspaceChanging = false; updateActions(); }
}

projectName.addEventListener('change',() => {
  const name = projectName.value.trim();
  if (!name) status.textContent = 'Project name cannot be empty. The previous name was kept.';
  else if (name !== workspace.name) changeArtboards(() => { workspace.renameProject(name); },false);
  projectName.value = workspace.name;
},{signal});
projectName.addEventListener('keydown',event => {
  if (event.key === 'Escape') { projectName.value = workspace.name; projectName.blur(); }
  else if (event.key === 'Enter') projectName.blur();
},{signal});
element('add-artboard').addEventListener('click',() => addArtboard('Added',() => {
  const result = importSvg('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"></svg>');
  if (result.status !== 'ready') throw new Error('Could not create an empty artboard.');
  const board = workspace.add(new ArtworkDocument(result.scene),'Artboard '+(workspace.artboards.length+1),{filename:'untitled.svg',originalSource:result.originalSource});
  activateArtboard(); stage.fit(); workspace.setEditor(board,captureEditor());
}),{signal});
element('duplicate-artboard').addEventListener('click',() => addArtboard('Duplicated as',() => {
  if (workspace.active) workspace.duplicate(workspace.active.id);
}),{signal});
element<HTMLSelectElement>('place-artboard').addEventListener('change',event => {
  const select = event.target as HTMLSelectElement,id = select.value;
  select.value = '';
  placeArtboard(id);
},{signal});
// Deleting a board is one workspace history entry, so the confirmation points at Undo instead of claiming permanence.
element('delete-artboard').addEventListener('click',async () => {
  const board = workspace.active;
  if (!board || workspace.artboards.length < 2) return;
  const users = usersOf(workspace,board.id);
  if (users.length) { status.textContent = `“${board.name}” is placed in ${users.map(name => `“${name}”`).join(', ')}. Delete those copies first.`; return; }
  const undoKey = APPLE ? '⌘Z' : 'Ctrl+Z';
  if (!await confirmAction(`Delete artboard “${board.name}”?`,
    `Its artwork, skeleton, bindings, weights and clips are removed from this project. Undo (${undoKey}) restores it.`,'Delete artboard')) return;
  if (workspace.active?.id !== board.id) return; // the board changed while the dialog was open
  await changeArtboards(() => { workspace.remove(board.id); });
  if (!workspace.artboards.some(candidate => candidate.id === board.id)) status.textContent = `Deleted artboard ${board.name} · Undo (${undoKey}) restores it.`;
},{signal});
element<HTMLSelectElement>('artboard-list').addEventListener('change',event => {
  const id = (event.target as HTMLSelectElement).value;
  changeArtboards(() => workspace.switchTo(id));
},{signal});
element<HTMLInputElement>('artboard-name').addEventListener('change',event => {
  const input = event.target as HTMLInputElement, before = workspace.active?.name;
  void changeArtboards(() => { if (workspace.active) workspace.rename(workspace.active.id,input.value); },false).then(() => {
    if (workspace.active && workspace.active.name !== before) status.textContent = 'Artboard renamed to “'+workspace.active.name+'”.';
  });
  input.value = workspace.active?.name ?? '';
},{signal});
element<HTMLInputElement>('artboard-name').addEventListener('keydown',event => {
  const input = event.target as HTMLInputElement;
  if (event.key === 'Escape') { input.value = workspace.active?.name ?? ''; input.blur(); }
  else if (event.key === 'Enter') input.blur();
},{signal});
for (const dimension of ['width','height'] as const) {
  const input = element<HTMLInputElement>('artboard-'+dimension);
  input.addEventListener('change',() => {
    const value = input.valueAsNumber;
    if (!Number.isFinite(value) || value <= 0 || value > 1e9) {
      input.value = model ? sizeText(model.scene[dimension]) : '';
      input.removeAttribute('aria-invalid');
      status.textContent = 'Artboard dimensions must be greater than zero and at most 1,000,000,000. Previous size kept.'; return;
    }
    const resized = runCommand('Artboard resized; artwork and skeleton unchanged.',doc =>
      doc.resizeArtboard(dimension === 'width' ? value : doc.scene.width,dimension === 'height' ? value : doc.scene.height));
    if (resized && stage.projectCamera.fitted) stage.fit();
    input.value = model ? sizeText(model.scene[dimension]) : ''; input.removeAttribute('aria-invalid');
  },{signal});
  input.addEventListener('keydown',event => {
    if (event.key === 'Escape') { input.value = model ? sizeText(model.scene[dimension]) : ''; input.removeAttribute('aria-invalid'); input.blur(); }
    else if (event.key === 'Enter') input.blur();
  },{signal});
}

function captureProject(): ProjectFile {
  if (!model) throw new Error('Add an artboard, import artwork, or open a project before saving.');
  rememberBoard();
  return workspace.capture();
}

function validateProjectView(board: ProjectArtboard,next: ArtworkDocument): void {
  if (next.animating) {
    const clip = next.clips.find(candidate => candidate.id === board.editor.timeline.clipId);
    evaluateAnimationPreview(next.scene,next.rig,next.bindings,next.weightedBindings,clip ?? REST_CLIP,clip ? board.editor.timeline.seconds : 0);
  } else {
    const artwork = evaluateRigid(next.scene,next.rig,next.bindings,next.mode);
    for (const [id,binding] of next.weightedBindings) {
      evaluateWeighted(binding,next.rig,next.mode); inverse(artwork.world(id));
    }
  }
}

function prepareWorkspace(project: ProjectFile): ArtworkWorkspace {
  const next = ArtworkWorkspace.fromProject(project);
  for (const board of project.artboards) validateProjectView(board,next.artboards.find(candidate => candidate.id === board.id)!.document);
  return next;
}

/** `content` is the stored content identity, when this project comes from local storage. */
function publishWorkspace(next: ArtworkWorkspace,content?: string): void {
  workspace = next; activeBoardId = null; activateArtboard();
  updateContent();
  contentToken = content ?? contentToken; safeToken = contentToken;
}

function projectError(error: unknown): void {
  element('project-error-message').textContent = error instanceof Error ? error.message : String(error);
  status.textContent = 'Project operation failed'+(model ? ' · Previous document preserved.' : '.');
  if (!projectErrorDialog.open) projectErrorDialog.showModal();
}

async function canSwitchProject(): Promise<boolean> {
  try { await localAutosave.flush(); }
  catch {
    if (!await confirmAction('Autosave failed','Switch projects and discard the unsaved changes in this project? Cancel keeps it open so you can download it with Save.','Discard and switch')) {
      projectsDialog.close();
      status.textContent = 'Current project kept open. Use Save to download your changes.';
      return false;
    }
  }
  return true;
}

element('close-project-error').addEventListener('click',() => projectErrorDialog.close(),{signal});
openProjectButton.addEventListener('click',() => {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (prepareProjectAction()) projectInput.click();
},{signal});
/** Browser download of generated text; the URL is revoked after the click is dispatched. */
function downloadText(filename: string,text: string,type: string): void {
  const url = URL.createObjectURL(new Blob([text],{type}));
  const link = make('a'); link.href = url; link.download = filename;
  document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url),1000);
}
saveProjectButton.addEventListener('click',() => {
  if (!model || !prepareProjectAction()) return;
  try {
    const project = captureProject(),text = encodeProject(project);
    const filename = project.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g,'_')+'.rigleaf.json';
    downloadText(filename,text,'application/json');
    updateContent(); safeToken = contentToken;
    status.textContent = 'Project download started · '+filename+(timeline.hasPreview ? '. Unrecorded preview not included. Use Key transform to keep it.' : '. Keep the file to reopen your work.');
  } catch (error) { projectError(error); }
},{signal});
const exportControls = new ExportControls({
  jump:async issue => {
    if (activeBoardId !== issue.board && !await changeArtboards(() => workspace.switchTo(issue.board))) return;
    if (!model) return;
    enterAnimate(model);
    timeline.selectClip(issue.clip,issue.time);
    selectNode(issue.node);
    refreshDocument();
    status.textContent = issue.message;
  },
  source: () => {
    const project = captureProject();
    if (!activeBoardId || !model) throw new Error('Open an artboard before exporting.');
    const {clipId,loop} = timeline.projectState();
    return {project,artboardId:activeBoardId,clipId,loop,document:model};
  },
  download: downloadText,
  announce: message => { status.textContent = message; },
  signal,
});
const stateControls: StateMachineControls = new StateMachineControls({
  getDocument:() => model,
  source:() => ({project:captureProject(),artboardId:activeBoardId!}),
  command:(message,run) => runCommand(message,run) ? null : status.textContent,
  history:redo => { void historyCommand(redo); },
  signal,
});
const assistant = new AssistantControls({
  source:() => model ? {project:captureProject(),key:projectId+':'+activeBoardId} : null,
  apply:async project => {
    const board = project.artboards.find(candidate => candidate.id === project.activeArtboardId)!;
    if (!await changeArtboards(() => {
      validateProjectView(board,ArtworkDocument.fromProject(board));
      workspace.replaceDocument(board,'AI changes');
    })) return status.textContent;
    scheduleCompletedAutosave();
    status.textContent = 'AI changes applied. Undo takes them back in one step.';
    return null;
  },
  importFile:file => importFile(file),
  signal,
});
element('assistant-open').addEventListener('click',async () => {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (prepareProjectAction()) assistant.open();
},{signal});
element('timeline-states').addEventListener('click',async () => {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!model || !prepareProjectAction()) return;
  stateControls.open();
},{signal});
exportButton.addEventListener('click',async () => {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!model || !prepareProjectAction()) return;
  try { exportControls.open(); }
  catch (error) { status.textContent = 'Export unavailable: '+(error instanceof Error ? error.message : String(error)); }
},{signal});
projectInput.addEventListener('change',async () => {
  const file = projectInput.files?.[0];
  if (file) await openProjectFile(file);
  projectInput.value = '';
},{signal});
/** Name the file someone actually picked instead of describing the project format to them. */
function explainProjectFile(text: string, error: unknown): unknown {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return new Error('This file is not a Rigleaf project. Choose the .rigleaf.json file you downloaded with Save.'); }
  const format = value !== null && typeof value === 'object' && 'format' in value ? value.format : undefined;
  if (format === 'rigleaf-runtime') return new Error('This is an animation exported for the player, which cannot be edited. Open the .rigleaf.json project you downloaded with Save instead.');
  if (format === 'rigleaf-rig-guide') return new Error('This is a rig guide, which adds a skeleton to artwork that is already open. Use Import guide in the Skeleton panel instead.');
  if (format === 'rigleaf-project') return error;
  return new Error('This JSON file is not a Rigleaf project. Choose the .rigleaf.json file you downloaded with Save.');
}
async function openProjectFile(file: File): Promise<void> {
  if (/\.svg$/i.test(file.name) || file.type === 'image/svg+xml') {
    projectsDialog.close();
    await importFile(file);
    return;
  }
  recoveryObsolete = true;
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!prepareProjectAction()) return;
  setFileBusy(true); status.textContent = 'Opening '+file.name+'…';
  try {
    if (file.size > MAX_PROJECT_BYTES) throw new Error(`Project exceeds the ${MAX_PROJECT_BYTES/1024/1024} MiB file limit.`);
    const text = await file.text();
    let project;
    try { project = decodeProject(text); } catch (error) { throw explainProjectFile(text,error); }
    const next = prepareWorkspace(project);
    if (!await canSwitchProject()) return;
    projectId = crypto.randomUUID();
    publishWorkspace(next); projectsDialog.close();
    lastReport = []; reportButton.hidden = true;
    status.textContent = 'Opened '+file.name+' · Project restored. History starts fresh; playback is paused.';
  } catch (error) { projectError(error); }
  finally { setFileBusy(false); }
}

function showReport(): void {
  element('report-title').textContent = lastReport.some(issue => issue.severity === 'error') ? 'Import blocked' : 'Import notes';
  element('report-summary').textContent = reportFilename+' · '+lastReport.length+' reported item'+(lastReport.length === 1 ? '' : 's');
  const list = element('report-list'); list.replaceChildren();
  for (const issue of lastReport) {
    const item = make('li','report-issue '+issue.severity);
    item.append(make('h3','',issue.message),make('code','',issue.location+' · '+issue.code),make('p','',issue.suggestion)); list.append(item);
  }
  if (!reportDialog.open) reportDialog.showModal();
}
reportButton.addEventListener('click',showReport,{signal});
element('close-report').addEventListener('click',() => reportDialog.close(),{signal});
guideButton.addEventListener('click',() => {
  if (!model || model.mode !== 'setup' || !prepareProjectAction()) return;
  guideInput.click();
},{signal});
guideInput.addEventListener('change',async () => {
  const file = guideInput.files?.[0]; if (!file) return;
  if (!model || model.mode !== 'setup' || model.animating) {
    status.textContent = 'Import a rig guide into the active artboard in Setup mode.';
    guideInput.value = ''; return;
  }
  if (!prepareProjectAction()) { guideInput.value = ''; return; }
  const target = model,boardId = activeBoardId;
  recoveryObsolete = true;
  setFileBusy(true);
  status.textContent = 'Reading rig guide '+file.name+'…';
  try {
    if (file.size > MAX_RIG_GUIDE_BYTES) throw new Error('Rig guide exceeds the 256 KiB read limit');
    const source = await file.text();
    if (model !== target || activeBoardId !== boardId || target.mode !== 'setup' || target.hasActiveGesture
      || stageGesture || boneGesture || weightGesture) throw new Error('Active artboard or mode changed while reading the guide; retry in Setup.');
    const report = target.importRigGuide(source);
    guideNotes.set(target, report.notes);
    rigVisible = true;
    refreshDocument();
    status.textContent = `Imported rig guide · ${report.bones} bones · ${report.rigidTargets} rigid targets · ${report.skeletonOnly} skeleton-only (unbound). No weights generated.`;
  } catch (error) {
    status.textContent = 'Rig guide import failed · '+(error instanceof Error ? error.message : String(error));
  } finally { guideInput.value = ''; setFileBusy(false); updateActions(); }
},{signal});

let placeRequested = false;
importButton.addEventListener('click',() => { placeRequested = false; fileInput.click(); },{signal});
element('empty-import').addEventListener('click',() => importButton.click(),{signal});
element('empty-open').addEventListener('click',() => void showProjects(),{signal});
element('empty-example').addEventListener('click',() => void openExample(),{signal});

const projectsDialog = element<HTMLDialogElement>('projects-dialog');
const recentDate = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short'});
async function showProjects(): Promise<void> {
  const list = element('projects-recent');
  list.replaceChildren(make('li','projects-empty','Loading recent projects…'));
  if (!projectsDialog.open) projectsDialog.showModal();
  let recent: Awaited<ReturnType<typeof localAutosave.listRecent>>;
  await localAutosave.flush().catch(() => { /* Keep older projects accessible on storage failure. */ });
  try { recent = await localAutosave.listRecent(); }
  catch (error) {
    list.replaceChildren(make('li','projects-empty','Recent projects are unavailable: '+(error instanceof Error ? error.message : String(error))));
    return;
  }
  if (!recent.length) { list.replaceChildren(make('li','projects-empty','No recent projects yet. Projects you edit appear here automatically.')); return; }
  list.replaceChildren(...recent.map(entry => {
    const item = make('li','recent-row'),button = make('button','recent-project'); button.type = 'button';
    const current = !!model && entry.id === projectId, name = entry.name || 'Untitled project';
    const text = make('span'); text.append(make('strong','',name),make('small','',recentDate.format(entry.savedAt)));
    button.append(text);
    if (current) { button.setAttribute('aria-current','true'); button.append(make('span','recent-badge','Open now')); }
    button.addEventListener('click',() => void (current ? projectsDialog.close() : openRecent(entry.id)));
    // The open project keeps autosaving into its entry, so only other projects can be deleted.
    const remove = make('button','icon-button recent-delete'); remove.type = 'button';
    remove.setAttribute('aria-label','Delete '+name); remove.title = current ? 'The open project cannot be deleted; switch projects first.' : 'Delete from this browser';
    remove.disabled = current;
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg'),path = document.createElementNS('http://www.w3.org/2000/svg','path');
    svg.setAttribute('viewBox','0 0 24 24'); svg.setAttribute('aria-hidden','true');
    path.setAttribute('d','M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6'); svg.append(path); remove.append(svg);
    remove.addEventListener('click',() => void deleteRecent(entry.id,name));
    item.append(button,remove); return item;
  }));
}
const confirmDialog = element<HTMLDialogElement>('confirm-dialog');
/** In-app replacement for window.confirm: resolves true only for the accept button; Escape/Cancel resolve false. */
function confirmAction(title: string,message: string,accept: string): Promise<boolean> {
  element('confirm-title').textContent = title;
  element('confirm-message').textContent = message;
  element('confirm-accept').textContent = accept;
  confirmDialog.returnValue = '';
  // ES2023 lib target: no Promise.withResolvers.
  return new Promise<boolean>(resolve => {
    confirmDialog.addEventListener('close',() => resolve(confirmDialog.returnValue === 'accept'),{once:true,signal});
    confirmDialog.showModal();
  });
}
async function deleteRecent(id: string,name: string): Promise<void> {
  if (!await confirmAction(`Delete “${name}”?`,'It is removed from this browser. Downloaded project files are not affected. This cannot be undone.','Delete project')) return;
  try {
    await localAutosave.removeRecent(id);
    status.textContent = 'Deleted local project · '+name+'.';
  } catch (error) { projectError(error); return; }
  await showProjects();
}
async function openRecent(id: string): Promise<void> {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!prepareProjectAction()) return;
  recoveryObsolete = true;
  setFileBusy(true); status.textContent = 'Opening recent project…';
  try {
    const record = await localAutosave.loadRecent(id);
    if (!record) throw new Error('This recent project is no longer stored in this browser.');
    // Stored projects are untrusted input: validate through the codec before publishing.
    const project = decodeProject(record.source),next = prepareWorkspace(project);
    if (!await canSwitchProject()) return;
    projectId = id;
    publishWorkspace(next,record.content); projectsDialog.close();
    lastReport = []; reportButton.hidden = true;
    status.textContent = 'Opened recent project · '+project.name+'. History starts fresh; playback is paused.';
  } catch (error) { projectError(error); }
  finally { setFileBusy(false); }
}
/** Bundled example: a kitchen scene and the characters placed in it (scripts/example-kitchen.ts). */
const EXAMPLE_PROJECT_URL = new URL('../examples/kitchen/kitchen.rigleaf-project.json',location.href);
async function openExample(): Promise<void> {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!prepareProjectAction()) return;
  recoveryObsolete = true;
  setFileBusy(true); status.textContent = 'Opening the example…';
  try {
    const response = await fetch(EXAMPLE_PROJECT_URL);
    if (!response.ok) throw new Error(`Example project could not be loaded (HTTP ${response.status}).`);
    // Fetched text is untrusted like any file: validate through the codec before publishing.
    const project = decodeProject(await response.text()),next = prepareWorkspace(project);
    if (!await canSwitchProject()) return;
    projectId = crypto.randomUUID();
    publishWorkspace(next);
    // The file stores neutral cameras; fit each board to this window once so every character starts fully in view.
    const first = workspace.active!.id;
    for (const board of workspace.artboards) { workspace.switchTo(board.id); activateArtboard(); stage.fit(); rememberBoard(); }
    workspace.switchTo(first); activateArtboard();
    projectsDialog.close();
    lastReport = []; reportButton.hidden = true;
    status.textContent = 'Opened example · '+project.name+'. Pick an artboard and press Play; edits are saved as a new local project.';
  } catch (error) { projectError(error); }
  finally { setFileBusy(false); }
}
async function newProject(): Promise<void> {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!prepareProjectAction()) return;
  recoveryObsolete = true;
  setFileBusy(true);
  try {
    const result = importSvg('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"></svg>');
    if (result.status !== 'ready') throw new Error('Could not create an empty artboard.');
    const next = new ArtworkWorkspace();
    next.add(new ArtworkDocument(result.scene),'Artboard 1',{filename:'untitled.svg',originalSource:result.originalSource});
    if (!await canSwitchProject()) return;
    projectId = crypto.randomUUID();
    publishWorkspace(next); stage.fit(); workspace.setEditor(workspace.active!,captureEditor());
    projectsDialog.close();
    lastReport = []; reportButton.hidden = true;
    status.textContent = 'New project · Import or place an SVG to start.';
  } catch (error) { projectError(error); }
  finally { setFileBusy(false); }
}
element('projects-button').addEventListener('click',() => void showProjects(),{signal});
element('close-projects').addEventListener('click',() => projectsDialog.close(),{signal});
element('projects-new').addEventListener('click',() => void newProject(),{signal});
element('projects-duplicate').addEventListener('click',async () => {
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return;
  if (!model || !prepareProjectAction()) return;
  setFileBusy(true);
  try {
    const project = captureProject();
    const recent = await localAutosave.listRecent().catch(() => []);
    const names = new Set(recent.map(entry => entry.name));
    names.add(project.name);
    const copy = {...project,name:copyName(project.name,names)};
    encodeProject(copy);
    const next = prepareWorkspace(copy);
    if (!await canSwitchProject()) return;
    projectId = crypto.randomUUID();
    publishWorkspace(next);
    projectsDialog.close();
    lastReport = []; reportButton.hidden = true;
    status.textContent = 'Opened an independent copy. Rename it in the top bar.';
  } catch (error) { projectError(error); return; }
  finally { setFileBusy(false); }
  projectName.focus();
  projectName.select();
},{signal});
element('projects-open-file').addEventListener('click',() => openProjectButton.click(),{signal});
element('projects-example').addEventListener('click',() => void openExample(),{signal});
element('place-svg').addEventListener('click',() => { placeRequested = true; fileInput.click(); },{signal});

// ---------- Keyboard shortcuts window ----------
const APPLE = /Mac|iPhone|iPad/.test(navigator.platform);
const shortcutsDialog = element<HTMLDialogElement>('shortcuts-dialog');
const shortcutsFilter = element<HTMLInputElement>('shortcuts-filter');
/** Rendered once from SHORTCUT_GROUPS; filtering only toggles `hidden`, so search text matches keys and actions. */
function renderShortcuts(): void {
  element('shortcuts-list').replaceChildren(...SHORTCUT_GROUPS.map(group => {
    const section = make('section','shortcuts-group');
    const heading = make('h3','',group.title); section.append(heading);
    if (group.scope) section.append(make('p','shortcuts-scope',group.scope));
    const list = make('dl');
    for (const shortcut of group.shortcuts) {
      const row = make('div','shortcut-row');
      const keys = make('dt');
      shortcut.keys.forEach((combo,index) => {
        if (index) keys.append(make('span','shortcut-or','or'));
        const chord = make('span','shortcut-chord');
        for (const key of combo) chord.append(make('kbd','',keyLabel(key,APPLE)));
        keys.append(chord);
      });
      row.append(keys,make('dd','',shortcut.action));
      row.dataset.search = (group.title+' '+shortcut.action+' '+shortcut.keys.flat().map(key => keyLabel(key,APPLE)).join(' ')).toLowerCase();
      list.append(row);
    }
    section.append(list); return section;
  }));
}
function filterShortcuts(): void {
  const terms = shortcutsFilter.value.toLowerCase().split(/\s+/).filter(Boolean);
  let any = false;
  for (const section of element('shortcuts-list').querySelectorAll<HTMLElement>('.shortcuts-group')) {
    let visible = false;
    for (const row of section.querySelectorAll<HTMLElement>('.shortcut-row')) {
      row.hidden = !terms.every(term => row.dataset.search!.includes(term));
      visible ||= !row.hidden;
    }
    section.hidden = !visible; any ||= visible;
  }
  element('shortcuts-empty').hidden = any;
}
function showShortcuts(): void {
  if (shortcutsDialog.open) return;
  shortcutsFilter.value = ''; filterShortcuts();
  shortcutsDialog.showModal();
  shortcutsFilter.focus();
}
renderShortcuts();
element('shortcuts-button').addEventListener('click',showShortcuts,{signal});
element('close-shortcuts').addEventListener('click',() => shortcutsDialog.close(),{signal});
shortcutsFilter.addEventListener('input',filterShortcuts,{signal});

// ---------- Context menus ----------
// Items delegate to the existing controls (toolbar, inspector, timeline buttons) so permissions, disabled states,
// history and status messages stay identical to the visible UI; the menu only adds a pointer-local way to reach them.
const contextMenu = new ContextMenu(document);
const MOD = APPLE ? '⌘' : 'Ctrl+';
function control(id: string): HTMLButtonElement | null {
  const found = document.getElementById(id);
  return found instanceof HTMLButtonElement && !found.hidden && found.getClientRects().length > 0 ? found : null;
}
/** A menu item that clicks an existing button; disabled when that button is missing, hidden or disabled. */
function delegate(id: string,label: string,shortcut?: string,danger = false): MenuEntry {
  const button = control(id);
  return {label,...(shortcut ? {shortcut} : {}),danger,disabled:!button || button.disabled,run:() => control(id)?.click()};
}
function editableField(id: string): HTMLInputElement | null {
  const input = document.getElementById(id);
  return input instanceof HTMLInputElement && !input.disabled ? input : null;
}
function focusField(id: string): void {
  const input = editableField(id);
  input?.focus(); input?.select();
}
function viewEntries(): MenuEntry[] {
  return [
    {label:'Fit view',shortcut:'F',disabled:!model,run:() => stage.fit()},
    {label:'Zoom in',disabled:!model,run:() => stage.zoomBy(1.25)},
    {label:'Zoom out',disabled:!model,run:() => stage.zoomBy(0.8)},
  ];
}
function historyEntries(): MenuEntry[] {
  return [delegate('undo',workspace.undoLabel ? 'Undo '+workspace.undoLabel : 'Undo',MOD+'Z'),
    delegate('redo',workspace.redoLabel ? 'Redo '+workspace.redoLabel : 'Redo',MOD+'Shift+Z')];
}
function playEntry(): MenuEntry {
  return delegate('timeline-play',control('timeline-play')?.textContent === 'Pause' ? 'Pause' : 'Play');
}
function animateEntries(): MenuEntry[] {
  return model?.animating ? ['separator',delegate('timeline-set-key','Key transform'),playEntry()] : [];
}
/** Artwork menu for the current selection; `node` is the clicked layer for per-layer visibility/lock. */
function artworkEntries(node: SceneNode): MenuEntry[] {
  const doc = model!, isRoot = node.id === doc.scene.root.id, setup = doc.mode === 'setup' && !doc.animating;
  const select = document.getElementById('binding-bone');
  const bones = select instanceof HTMLSelectElement && !select.disabled ? doc.rig.bones : [];
  const bindTo: MenuEntry[] = bones.map(bone => ({label:bone.name,checked:doc.bindings.get(node.id)?.boneId === bone.id,
    run:() => {
      const current = document.getElementById('binding-bone');
      if (!(current instanceof HTMLSelectElement)) return;
      current.value = bone.id; current.dispatchEvent(new Event('change'));
      control('bind-rigid')?.click();
    }}));
  return [
    {label:'Rename',shortcut:'F2',disabled:!editableField('rename-node'),run:() => focusField('rename-node')},
    delegate('duplicate','Duplicate',MOD+'D'),
    delegate('delete','Delete','Del',true),
    'separator',
    {label:'Edit points',shortcut:'P',disabled:!setup || node.kind !== 'path' || !doc.canEditSelection(),run:() => setTool('points')},
    delegate('group','Group',MOD+'G'),
    delegate('ungroup','Ungroup',MOD+'Shift+G'),
    delegate('bring-forward','Bring forward',MOD+']'),
    delegate('send-backward','Send backward',MOD+'['),
    'separator',
    ...(isRoot ? [] : [
      {label:node.visible ? 'Hide' : 'Show',disabled:!setup,run:() => runCommand(node.visible ? 'Layer hidden.' : 'Layer shown.',d => d.setVisible(node.id,!node.visible))},
      {label:node.locked ? 'Unlock' : 'Lock',disabled:!setup,run:() => runCommand(node.locked ? 'Layer unlocked.' : 'Layer locked.',d => d.setLocked(node.id,!node.locked))},
    ] satisfies MenuEntry[]),
    'separator',
    {label:'Bind rigidly to',disabled:!setup || isRoot || !bones.length,submenu:bindTo},
    delegate('unbind-rigid','Detach rigid binding'),
    delegate('bind-weighted',control('bind-weighted')?.textContent ?? 'Bind with weights'),
    delegate('unbind-weighted','Detach weights'),
    ...animateEntries(),
    'separator',
    {label:'Fit view',shortcut:'F',run:() => stage.fit()},
  ];
}
function boneEntries(): MenuEntry[] {
  return [
    {label:'Rename bone',shortcut:'F2',disabled:!editableField('bone-name'),run:() => focusField('bone-name')},
    delegate('delete-bone','Delete bone and descendants','Del',true),
    'separator',
    delegate('reset-pose','Reset pose'),
    {label:'Edit weights',disabled:!model?.weightedBindings.size || !!model?.animating,run:() => setTool('weights')},
    ...animateEntries(),
    'separator',
    delegate('toggle-skeleton',rigVisible ? 'Hide skeleton' : 'Show skeleton'),
  ];
}
function canvasEntries(): MenuEntry[] {
  const empty = !model;
  return [
    delegate(empty ? 'empty-import' : 'import-svg','Import SVG…'),
    delegate('place-svg','Place SVG…'),
    ...(empty ? [delegate('empty-open','Open a project…'),delegate('empty-example','Open example')] : []),
    'separator',
    ...historyEntries(),
    ...(model?.selection.length || model?.rigSelection ? [{label:'Deselect',shortcut:'Esc',run:() => { selectBone(null); selectNode(null); }} satisfies MenuEntry] : []),
    'separator',
    ...viewEntries(),
    'separator',
    delegate('toggle-skeleton',rigVisible ? 'Hide skeleton' : 'Show skeleton'),
    delegate('toggle-mesh',control('toggle-mesh')?.textContent ?? 'Show mesh'),
    ...animateEntries(),
    'separator',
    {label:'Keyboard shortcuts',shortcut:'?',run:showShortcuts},
  ];
}
function artboardEntries(id: string): MenuEntry[] {
  const exists = workspace.artboards.some(candidate => candidate.id === id);
  const switchTo = (then?: () => void) => async () => { if (await changeArtboards(() => workspace.switchTo(id))) then?.(); };
  return [
    {label:'Open artboard',disabled:!exists,run:switchTo()},
    {label:'Place in this artboard',disabled:!workspace.active || !canPlace() || !placeable(workspace,workspace.active).some(board => board.id === id),run:() => placeArtboard(id)},
    {label:'Rename artboard',disabled:!exists,run:switchTo(() => focusField('artboard-name'))},
    {label:'Duplicate artboard',disabled:!exists,run:switchTo(() => control('duplicate-artboard')?.click())},
    {label:'Delete artboard',danger:true,disabled:!exists || workspace.artboards.length < 2,run:switchTo(() => control('delete-artboard')?.click())},
  ];
}
function keyEntries(): MenuEntry[] {
  const easing = (value: string,label: string): MenuEntry => ({label,run:() => {
    const select = document.getElementById('timeline-easing');
    if (!(select instanceof HTMLSelectElement)) return;
    select.value = value;
    select.dispatchEvent(new Event('change'));
  }});
  return [
    {label:'Duplicate keys at playhead',disabled:!control('timeline-duplicate-keys') || control('timeline-duplicate-keys')!.disabled,run:() => timeline.duplicateKeysAtPlayhead()},
    delegate('timeline-delete-keys','Delete keys','Del',true),
    'separator',
    {label:'Easing',disabled:!control('timeline-apply-keys'),submenu:[easing('linear','Linear'),easing('stepped','Stepped'),
      easing('ease-in','Ease in'),easing('ease-out','Ease out'),easing('ease-in-out','Ease in-out'),easing('overshoot','Overshoot')]},
    'separator',
    delegate('timeline-insert-key','Key channel at playhead'),
    delegate('timeline-set-key','Key transform'),
  ];
}
function recentEntries(row: HTMLElement): MenuEntry[] {
  const open = row.querySelector<HTMLButtonElement>('.recent-project'),remove = row.querySelector<HTMLButtonElement>('.recent-delete');
  return [
    {label:open?.getAttribute('aria-current') === 'true' ? 'Return to project' : 'Open',run:() => open?.click()},
    {label:'Delete…',danger:true,disabled:!remove || remove.disabled,run:() => remove?.click()},
  ];
}
/** Resolves the right-clicked surface, selects it like a left click would, and lists its actions. Null keeps the
 * browser's native menu (text fields, unrelated chrome). */
function contextEntries(target: Element): MenuEntry[] | null {
  if (target.closest('input,textarea,select,[contenteditable="true"]')) return null;
  const recent = target.closest<HTMLElement>('.recent-row');
  if (recent) return recentEntries(recent);
  if (document.querySelector('dialog[open]')) return null;
  if (stageGesture || boneGesture || weightGesture || fileBusy) return [];
  const tree = target.closest<HTMLElement>('#hierarchy [role="treeitem"]');
  if (tree?.dataset.nodeId && model) {
    const id = tree.dataset.nodeId;
    if (!model.selection.includes(id)) selectNode(id,'replace',true);
    const node = model.nodes.get(id);
    return node ? artworkEntries(node) : null;
  }
  const boneItem = target.closest<HTMLElement>('#skeleton-tree [role="treeitem"]');
  if (boneItem?.dataset.boneId && model) {
    if (model.rigSelection?.id !== boneItem.dataset.boneId) selectBone({id:boneItem.dataset.boneId,part:'bone'});
    return boneEntries();
  }
  if (target.closest('#timeline-tracks') && model?.animating) {
    if (timeline.selectKeyTarget(target)) return keyEntries();
    return [delegate('timeline-insert-key','Key channel at playhead'),delegate('timeline-set-key','Key transform'),'separator',playEntry()];
  }
  if (target.closest('#empty-stage')) return canvasEntries();
  const hit = stage.contextTarget(target);
  if (!hit) return null;
  if (hit.kind === 'artboard') return artboardEntries(hit.id);
  if (hit.kind === 'bone') {
    if (model?.rigSelection?.id !== hit.selection.id) selectBone(hit.selection);
    return boneEntries();
  }
  if (hit.kind === 'node' && model) {
    if (!model.selection.includes(hit.id)) selectNode(hit.id);
    const node = model.nodes.get(hit.id);
    return node ? artworkEntries(node) : null;
  }
  return canvasEntries();
}
document.addEventListener('contextmenu',event => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target || contextMenu.element.contains(target)) return;
  const entries = contextEntries(target);
  if (entries === null) return;
  event.preventDefault();
  // Keyboard invocation (Menu key / Shift+F10) reports no pointer position: anchor to the target instead.
  let x = event.clientX,y = event.clientY;
  if (x === 0 && y === 0) { const box = target.getBoundingClientRect(); x = box.left + Math.min(box.width,24); y = box.bottom; }
  contextMenu.open(x,y,entries,document.activeElement instanceof HTMLElement ? document.activeElement : null,target.closest<HTMLElement>('dialog[open]') ?? document.body);
},{signal});
fileInput.addEventListener('change',async () => {
  const file = fileInput.files?.[0],place = placeRequested; placeRequested = false;
  if (file) await importFile(file,place);
  fileInput.value = '';
},{signal});
/** Place adds to the open board; otherwise artwork fills an empty board or opens a new one. False when nothing was imported. */
async function importFile(file: File,place = false): Promise<boolean> {
  recoveryObsolete = true;
  stage.cancelInteractions(); timeline.cancelInteractions();
  if (timeline.hasPreview && !await timeline.resolvePreview()) return false;
  if (!prepareProjectAction()) return false;
  setFileBusy(true); status.textContent = 'Reading '+file.name+'…'; reportFilename = file.name;
  try {
    if (file.size > 8_000_000) throw new Error('File exceeds the 8 MB read limit; reduce it to at most 2,000,000 SVG source characters.');
    const result = importSvg(await file.text());
    lastReport = result.report; reportButton.hidden = result.report.length === 0;
    if (result.status === 'blocked') {
      status.textContent = 'Import blocked'+(model ? ' · Previous artwork preserved.' : ' · Fix the source and retry.'); showReport(); return false;
    }
    const name = file.name.replace(/\.svg$/i,'') || 'Untitled artboard';
    const source = {originalSource:result.originalSource,filename:file.name};
    if (model && workspace.active && (place || model.scene.root.children.length === 0)) {
      if (model.animating || model.mode !== 'setup') throw new Error('Return to Setup to place SVG artwork into this artboard.');
      const empty = model.scene.root.children.length === 0;
      const placed = runCommand('Placed '+file.name+' into '+workspace.active.name+(lastReport.length ? ' · '+lastReport.length+' import notes' : ''),
        () => workspace.placeScene(!place && empty ? result.scene : centeredInView(result.scene),name,source,!place && empty));
      if (placed && empty && !place) stage.fit();
      return placed;
    }
    const next = new ArtworkDocument(result.scene);
    rememberBoard();
    try { workspace.add(next,name,source); }
    catch (error) {
      // Never accept artwork that could be edited but not saved or autosaved.
      lastReport = [...result.report,{severity:'error',code:'project-limit',location:'/',
        message:'This SVG cannot be stored as an editable Rigleaf project: '+(error instanceof Error ? error.message : String(error)),
        suggestion:'Reduce path commands, metadata length or coordinate range, use invertible transforms, then import it again.'}];
      reportButton.hidden = false;
      status.textContent = 'Import blocked'+(model ? ' · Previous artwork preserved.' : ' · Fix the source and retry.'); showReport(); return false;
    }
    activateArtboard(); stage.fit(); rememberBoard();
    status.textContent = 'Imported '+file.name+' · '+model!.nodes.size+' layers'+(lastReport.length ? ' · '+lastReport.length+' import notes' : '');
    return true;
  } catch (error) {
    lastReport = [{severity:'error',code:'read-error',location:file.name,message:error instanceof Error ? error.message : String(error),
      suggestion:'Check the file, correct the source, then import it again.'}];
    reportButton.hidden = false; status.textContent = 'Import failed'+(model ? ' · Previous artwork preserved.' : '.'); showReport();
    return false;
  } finally { setFileBusy(false); }
}
rigControls.render(); updateActions(); renderArtboards();
void recoverLocalProject();
document.addEventListener('visibilitychange',() => {
  if (document.hidden) void localAutosave.flush().catch(() => { /* Status exposes the storage failure. */ });
},{signal});
window.addEventListener('pagehide',event => {
  if (event.persisted) {
    // A cached page resumes with the same DOM, event handlers and storage queue.
    stage.cancelInteractions(); timeline.cancelInteractions();
    void localAutosave.flush().catch(() => { /* Status exposes the storage failure. */ });
    return;
  }
  autosaveStopping = true;
  abort.abort(); removeNumberScrubbing(); removeResizers(); timeline.destroy(); rigControls.destroy(); stage.destroy();
  // Best effort only: unloading may terminate IndexedDB before this completes.
  void localAutosave.flush().then(() => localAutosave.dispose(),() => localAutosave.dispose());
},{signal});
