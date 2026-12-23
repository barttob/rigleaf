import type { ArtworkDocument } from './document.ts';
import type { RigSelection } from '../rig/authoring.ts';
import { MIN_WEIGHT_BRUSH_RADIUS, MAX_WEIGHT_BRUSH_RADIUS, type WeightBrush, type WeightVertex } from '../rig/weight-edit.ts';
import { automaticWeightSettings, automaticWeightedBinding } from '../rig/weighted.ts';
import type { AutomaticWeightSettings, BoneWeightEnvelope, WeightedBinding, WeightedBindings } from '../rig/weighted.ts';
import type { WeightEditing } from './stage.ts';

export interface WeightControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly isActive: () => boolean;
  readonly onActivate: () => void;
  readonly onPosePreview: (enabled:boolean) => void;
  readonly onSelectBone: (selection: RigSelection) => void;
  readonly onCommand: (label:string, command:(document:ArtworkDocument)=>boolean) => void;
  readonly onViewChange: (inspector:boolean) => void;
  readonly onError: (error:unknown) => void;
}
function make<K extends keyof HTMLElementTagNameMap>(tag:K, className='', text?:string):HTMLElementTagNameMap[K] {
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function sameVertex(a:WeightVertex,b:WeightVertex):boolean {
  return a.part === b.part && a.contour === b.contour && a.vertex === b.vertex;
}
/** Vertex references stay meaningful only while spacing and every ring's sample count are unchanged. */
function topologyKey(binding:WeightedBinding|undefined):string {
  return binding ? binding.spacing+'|'+binding.parts.map(part => part.contours.map(ring => ring.length).join(',')).join(';') : '';
}

/** Target mesh, vertex selection and brush settings are editor view state, not project data. */
export class WeightControls {
  private readonly options:WeightControlsOptions;
  private currentDocument:ArtworkDocument|null = null;
  private artworkSelection:readonly string[]|null = null;
  private nodeId:string|null = null;
  private lastBone:string|null = null;
  private envelopeBone:string|null = null;
  private keepManual = true;
  private binding:WeightedBinding|undefined;
  private topology = '';
  private selected:readonly WeightVertex[] = [];
  /** Vertices picked in Setup are not marked over a pose, where they cannot be edited. */
  private selectedIn:'setup'|'pose' = 'setup';
  private operation:'select'|WeightBrush['operation'] = 'select';
  /** Null until the user sets one: the brush then fits the artboard's largest weighted layer, so it never
   * changes size when a stroke moves on to another layer. */
  private chosenRadius:number|null = null;
  private fitted:{bindings:WeightedBindings;radius:number}|null = null;
  private strength = 0.35;
  private autoSmooth = true;
  private preview: {
    model: ArtworkDocument; nodeId: string; source: WeightedBinding; candidate: WeightedBinding;
    settings: AutomaticWeightSettings; scene: ArtworkDocument['scene'];
    bones: ArtworkDocument['rig']['bones']; bindings: WeightedBindings;
  } | null = null;

  constructor(options:WeightControlsOptions) { this.options = options; }
  private get radius():number {
    if (this.chosenRadius !== null) return this.chosenRadius;
    const bindings = this.options.getDocument()?.weightedBindings;
    if (!bindings?.size) return 24;
    if (this.fitted?.bindings === bindings) return this.fitted.radius;
    let size = 0;
    for (const binding of bindings.values()) {
      let left = Infinity,top = Infinity,right = -Infinity,bottom = -Infinity;
      for (const part of binding.parts) for (const ring of part.contours) for (const {point} of ring) {
        left = Math.min(left,point.x); right = Math.max(right,point.x); top = Math.min(top,point.y); bottom = Math.max(bottom,point.y);
      }
      size = Math.max(size,right-left,bottom-top);
    }
    // An eighth of the artwork covers a joint without reaching the next one.
    const radius = Math.max(MIN_WEIGHT_BRUSH_RADIUS,Math.min(MAX_WEIGHT_BRUSH_RADIUS,Number((size/8).toPrecision(2))));
    this.fitted = {bindings,radius};
    return radius;
  }
  private frozen: Pick<ArtworkDocument,'scene'|'rig'> | null = null;
  setPosedPreview(enabled:boolean):void {
    const model = this.options.getDocument();
    this.preview = null;
    this.frozen = enabled && model ? {scene:model.scene,rig:model.rig} : null;
  }
  stopPosedPreview():void { this.frozen = null; }
  get posedPreview():boolean {
    const model = this.options.getDocument();
    if (this.frozen && (!model || model.mode !== 'setup' || !this.options.isActive() || !model.weightedBindings.size ||
      model.scene !== this.frozen.scene || model.rig !== this.frozen.rig)) this.frozen = null;
    return !!this.frozen;
  }

  private sync():ArtworkDocument|null {
    const model = this.options.getDocument();
    if (model !== this.currentDocument) {
      this.preview = null;
      this.envelopeBone = null;
      this.currentDocument = model; this.nodeId = null; this.lastBone = null; this.chosenRadius = null;
      this.selected = []; this.artworkSelection = null; this.binding = undefined; this.topology = '';
    }
    if (!model) return null;
    if (this.preview && (this.preview.model !== model || this.preview.scene !== model.scene
      || this.preview.bones !== model.rig.bones || this.preview.bindings !== model.weightedBindings)) this.preview = null;
    if (model.rigSelection) this.lastBone = model.rigSelection.id;
    let target = this.nodeId;
    // Outside Weights, unbound paths remain eligible for automatic binding previews.
    const editing = this.options.isActive() && model.weightedBindings.size > 0;
    if (model.selection !== this.artworkSelection && model.selection.length) {
      target = model.selection.find(id => editing ? model.weightedBindings.has(id) : model.nodes.get(id)?.kind === 'path') ?? [...model.weightedBindings.keys()].find(id => {
        let parent:string|null|undefined = id;
        while (parent != null) { if (model.selection.includes(parent)) return true; parent = model.parentId(parent); }
        return false;
      }) ?? target;
    }
    this.artworkSelection = model.selection;
    if (!target || (editing ? !model.weightedBindings.has(target) : model.nodes.get(target)?.kind !== 'path')) {
      target = model.weightedBindings.keys().next().value ?? null;
    }
    if (target !== this.nodeId) { this.nodeId = target; this.selected = []; this.preview = null; }
    const binding = target ? model.weightedBindings.get(target) : undefined;
    if (binding !== this.binding) {
      // Weight edits, transforms and rest rebinds keep sample order; regeneration and its undo may not.
      const topology = topologyKey(binding);
      if (topology !== this.topology) this.selected = [];
      this.binding = binding; this.topology = topology;
    }
    return model;
  }

  /** View-only overlays; neither autosave nor document history can observe a candidate. */
  candidateBindings():WeightedBindings|null {
    this.sync();
    if (!this.preview) return null;
    const bindings = new Map(this.preview.model.weightedBindings);
    bindings.set(this.preview.nodeId, this.preview.candidate);
    return bindings;
  }

  envelopes():readonly BoneWeightEnvelope[] {
    this.sync();
    return this.preview?.settings.bones ?? [];
  }

  /** Candidates are centred on the recommended (geometry-fitted) weights; blend 0 = tighter, 1 = smoother. */
  private showCandidate(blend:number, render = true):void {
    try {
      const model = this.sync();
      if (!model || !this.nodeId) return;
      const source = this.preview?.source ?? model.weightedBindings.get(this.nodeId) ?? model.automaticWeightSource(this.nodeId);
      const next = automaticWeightSettings(model.rig,source.spacing,'balanced',source,blend);
      const candidate = automaticWeightedBinding(source,model.rig,next,this.keepManual);
      this.preview = {model,nodeId:this.nodeId,source,candidate,settings:next,
        scene:model.scene,bones:model.rig.bones,bindings:model.weightedBindings};
      this.options.onViewChange(render);
    } catch (error) { this.options.onError(error); }
  }

  private automaticInspector(model:ArtworkDocument):HTMLElement {
    const section = make('section','inspector-section automatic-weights');
    section.id = 'automatic-weights'; section.append(make('h3','','Automatic weighting'));
    const existing = this.nodeId ? model.weightedBindings.get(this.nodeId) : undefined;
    const available = !!this.nodeId && !!model.rig.bones.length && !model.isHidden(this.nodeId)
      && !model.isLocked(this.nodeId) && (model.mode === 'setup' || !!existing);
    const current = this.preview?.settings.blend ?? existing?.automatic?.blend
      ?? (existing?.automatic ? {tight:0,balanced:0.5,smooth:1}[existing.automatic.preset] : 0.5);
    const choices = make('div','binding-actions');
    for (const [label,blend,id] of [['Tighter',0,'automatic-tight'],['Recommended',0.5,'automatic-balanced'],['Smoother',1,'automatic-smooth']] as const) {
      const button = make('button','quiet-button',label); button.type = 'button'; button.id = id; button.disabled = !available;
      button.setAttribute('aria-pressed',String(!!this.preview && this.preview.settings.blend === blend));
      button.addEventListener('click',() => this.showCandidate(blend)); choices.append(button);
    }
    section.append(choices);
    const sliderLabel = make('label','edit-field','Falloff · tighter ↔ smoother'),slider = make('input');
    slider.type = 'range'; slider.id = 'automatic-blend'; slider.min = '0'; slider.max = '100'; slider.step = '1';
    slider.value = String(Math.round(current*100)); slider.disabled = !available;
    slider.setAttribute('list','automatic-blend-marks');
    const marks = make('datalist'); marks.id = 'automatic-blend-marks';
    for (const value of ['0','50','100']) { const option = make('option'); option.value = value; marks.append(option); }
    // Live candidate while dragging; the inspector re-renders only on release so the slider keeps the pointer.
    slider.addEventListener('input',() => this.showCandidate(Number(slider.value)/100,false));
    slider.addEventListener('change',() => this.showCandidate(Number(slider.value)/100));
    sliderLabel.append(slider,marks); section.append(sliderLabel);
    const keepLabel = make('label','weight-check'),keep = make('input');
    keep.type = 'checkbox'; keep.id = 'automatic-keep-manual'; keep.checked = this.keepManual;
    keep.addEventListener('change',() => { this.keepManual = keep.checked; if (this.preview) this.showCandidate(this.preview.settings.blend ?? 0.5); });
    keepLabel.append(keep,` Keep manual corrections (${existing?.manual?.length ?? 0} vertices)`); section.append(keepLabel);
    section.append(make('p','selection-note',existing
      ? 'Recommended fits each bone to the artwork nearest it; bones with an explicit Influence range keep it. Preview, switch to Pose and bend to test, then Apply.'
      : 'Preview a selected path before binding, including curved strokes and imported linear gradients. Dashed strokes and clipped artwork remain unsupported.'));
    const preview = this.preview;
    if (!preview) return section;
    const status = make('p','selection-note',`Unsaved candidate · falloff ${Math.round((preview.settings.blend ?? 0.5)*100)}% — compare, then Apply or Cancel.`);
    status.id = 'automatic-preview-status'; status.setAttribute('role','status'); section.append(status);
    for (const warning of preview.candidate.warnings) {
      const note = make('p','geometry-warning',warning); note.setAttribute('role','status'); section.append(note);
    }
    const actions = make('div','binding-actions');
    const apply = make('button','quiet-button','Apply automatic weights'); apply.type = 'button'; apply.id = 'automatic-apply';
    apply.disabled = model.mode !== 'setup' || !available;
    apply.addEventListener('click',() => {
      if (apply.disabled) return;
      this.preview = null;
      this.options.onCommand('Automatic weights applied.',document => document.applyAutomaticWeights(preview.nodeId,preview.settings,preview.source.spacing,this.keepManual));
      this.options.onViewChange(true);
    });
    const cancel = make('button','quiet-button','Cancel preview'); cancel.type = 'button'; cancel.id = 'automatic-cancel';
    cancel.addEventListener('click',() => { this.preview = null; this.options.onViewChange(true); });
    actions.append(apply,cancel); section.append(actions);
    if (model.mode !== 'setup') section.append(make('p','selection-note','Pose is inspection only. Return to Setup to Apply; Cancel keeps all original/manual weights.'));
    return section;
  }

  activate():void {
    const model = this.sync();
    if (!model || model.rigSelection || !model.rig.bones.length) return;
    const id = model.rig.bones.find(bone => bone.id === this.lastBone)?.id ?? model.rig.bones[0]!.id;
    this.options.onSelectBone({id,part:'bone'});
  }

  context():WeightEditing|null {
    const model = this.sync();
    if (!model || !this.nodeId) return null;
    const boneId = this.preview
      ? this.preview.settings.bones.find(envelope => envelope.boneId === (this.envelopeBone ?? this.lastBone))?.boneId ?? this.preview.settings.bones[0]?.boneId
      : model.rigSelection?.id;
    if (!boneId) return null;
    return {nodeId:this.nodeId,boneId,vertices:this.selectedIn === model.mode ? this.selected : [],
      brush:this.preview || this.operation === 'select' ? null : {operation:this.operation,radius:this.radius,strength:this.strength,autoSmooth:this.autoSmooth}};
  }

  setTarget(nodeId:string):void {
    const model = this.sync();
    if (!model?.weightedBindings.has(nodeId) || nodeId === this.nodeId) return;
    this.nodeId = nodeId; this.selected = []; this.preview = null;
    this.options.onViewChange(true);
  }

  selectVertex(vertex:WeightVertex|null,additive:boolean):void {
    this.selectedIn = this.sync()?.mode ?? 'setup';
    if (!vertex) { if (!additive) this.selected = []; }
    else if (additive) this.selected = this.selected.some(ref => sameVertex(ref,vertex))
      ? this.selected.filter(ref => !sameVertex(ref,vertex)) : [...this.selected,vertex];
    else this.selected = [vertex];
    this.options.onViewChange(true);
  }

  inspector():HTMLElement|null {
    const model = this.sync();
    if (!model || !this.nodeId) return null;
    const container = make('div');
    if (!this.posedPreview) container.append(this.automaticInspector(model));
    if (!model.weightedBindings.has(this.nodeId)) return container;
    const section = make('section','inspector-section weight-correction');
    section.id = 'weight-correction'; section.append(make('h3','','Weight correction'));
    container.append(section);
    const pose = model.mode === 'pose';
    const toggle = make('button','quiet-button',this.posedPreview ? 'Show rest position' : 'Edit weights in pose');
    toggle.type = 'button'; toggle.id = 'weight-pose-preview'; toggle.disabled = !!this.preview;
    toggle.setAttribute('aria-pressed',String(this.posedPreview));
    toggle.addEventListener('click',() => this.options.onPosePreview(!this.posedPreview));
    section.append(toggle);
    if (this.posedPreview) section.append(make('p','selection-note','Setup · Posed preview. Paint on the bent mesh without moving bones.'));
    else if (pose) section.append(make('p','selection-note','Edit weights in pose switches to Setup and keeps this bend visible.'));
    if (!this.options.isActive()) {
      const enter = make('button','quiet-button',pose ? 'Inspect weights' : 'Edit weights'); enter.type = 'button'; enter.id = 'edit-weights';
      enter.addEventListener('click',this.options.onActivate); section.append(enter);
      if (!pose) section.append(make('p','selection-note','Select a bone to inspect its influences; use Weights to select vertices or paint.'));
      return container;
    }
    const binding = model.weightedBindings.get(this.nodeId)!;
    const boneId = model.rigSelection?.id ?? '';
    const meshLabel = make('label','edit-field','Weighted artwork'),mesh = make('select'); mesh.id = 'weight-artwork';
    for (const id of model.weightedBindings.keys()) {
      const option = make('option','',model.nodes.get(id)!.name); option.value = id; mesh.append(option);
    }
    mesh.value = this.nodeId;
    mesh.addEventListener('change',() => { this.nodeId = mesh.value; this.selected = []; this.preview = null; this.options.onViewChange(true); });
    meshLabel.append(mesh); section.append(meshLabel);
    const boneLabel = make('label','edit-field','Selected bone'),bone = make('select'); bone.id = 'weight-bone';
    const placeholder = make('option','','Choose a bone'); placeholder.value = ''; bone.append(placeholder);
    for (const definition of model.rig.bones) {
      const option = make('option','',definition.name); option.value = definition.id; bone.append(option);
    }
    bone.value = boneId;
    bone.addEventListener('change',() => { if (bone.value) this.options.onSelectBone({id:bone.value,part:'bone'}); });
    boneLabel.append(bone); section.append(boneLabel);
    let clipped = false;
    for (let id:string|null|undefined = this.nodeId; id != null; id = model.parentId(id)) {
      if (model.nodes.get(id)!.clipPath !== null) clipped = true;
    }
    const editable = !this.preview && model.mode === 'setup' && !!boneId && !model.isHidden(this.nodeId) && !model.isLocked(this.nodeId) && !clipped;
    const legend = make('div','weight-legend'); legend.append(make('span','','0%'),make('span','','Selected bone influence'),make('span','','100%')); section.append(legend);
    const count = make('p','selection-note',`${this.selected.length} selected vertices`); count.id = 'weight-selection-count'; section.append(count);
    const selection = make('div','binding-actions');
    const allVertices = binding.parts.flatMap((part,p) => part.contours.flatMap((ring,c) => ring.map((_,v) => ({part:p,contour:c,vertex:v}))));
    for (const [label,id,refs] of [['Select all','weight-select-all',allVertices],['Clear','weight-clear-selection',[]]] as const) {
      const button = make('button','quiet-button',label); button.type = 'button'; button.id = id;
      button.addEventListener('click',() => { this.selected = refs; this.selectedIn = model.mode; this.options.onViewChange(true); }); selection.append(button);
    }
    section.append(selection);
    const selectedWeights = this.selected.map(ref => binding.parts[ref.part]!.contours[ref.contour]![ref.vertex]!.influences);
    const paletteIndex = binding.boneIds.indexOf(boneId);
    const values = selectedWeights.map(influences => influences.find(influence => influence.bone === paletteIndex)?.weight ?? 0);
    const numericLabel = make('label','edit-field','Selected bone weight (%)'),numeric = make('input');
    numeric.type = 'number'; numeric.id = 'weight-value'; numeric.min = '0'; numeric.max = '100'; numeric.step = '1';
    const common = values[0];
    numeric.value = common !== undefined && values.every(value => Math.abs(value-common) < 1e-10) ? String(Number((common*100).toFixed(6))) : '';
    numeric.placeholder = values.length ? 'Mixed' : 'Select vertices'; numeric.disabled = !editable || !this.selected.length;
    numericLabel.append(numeric); section.append(numericLabel);
    const apply = (weight:number) => {
      const target = this.nodeId!,refs = this.selected;
      this.options.onCommand('Vertex influences updated.',document => document.setVertexWeight(target,boneId,refs,weight));
    };
    const actions = make('div','binding-actions');
    const set = make('button','quiet-button','Set weight'); set.type = 'button'; set.id = 'weight-apply';
    set.disabled = !editable || !this.selected.length;
    const commit = () => {
      if (set.disabled) return;
      const value = Number(numeric.value);
      if (!numeric.value.trim() || !Number.isFinite(value) || value < 0 || value > 100) {
        numeric.setAttribute('aria-invalid','true'); this.options.onError(new Error('Weight must be between 0 and 100 percent')); return;
      }
      apply(value/100);
    };
    set.addEventListener('click',commit);
    numeric.addEventListener('change',commit);
    numeric.addEventListener('keydown',event => { if (event.key === 'Enter') { event.preventDefault(); commit(); } });
    const assign = make('button','quiet-button','Assign fully'); assign.type = 'button'; assign.id = 'weight-assign'; assign.disabled = set.disabled;
    assign.addEventListener('click',() => { if (!assign.disabled) apply(1); });
    const remove = make('button','quiet-button','Remove influence'); remove.type = 'button'; remove.id = 'weight-remove'; remove.disabled = set.disabled;
    remove.addEventListener('click',() => { if (!remove.disabled) apply(0); });
    actions.append(set,assign,remove); section.append(actions);
    if (selectedWeights.length) {
      const list = make('dl','properties weight-influences'); list.id = 'weight-influences';
      binding.boneIds.forEach((id,index) => {
        const mean = selectedWeights.reduce((sum,influences) => sum+(influences.find(influence => influence.bone === index)?.weight ?? 0),0)/selectedWeights.length;
        if (mean > 0) list.append(make('dt','',model.rig.bones.find(definition => definition.id === id)!.name),make('dd','',(mean*100).toFixed(2)+'%'));
      });
      section.append(make('p','selection-note','Mean influences of selected vertices'),list);
    }
    const modeLabel = make('label','edit-field','Weight tool'),mode = make('select'); mode.id = 'weight-operation';
    for (const [value,label] of [['select','Select vertices'],['add','Paint add'],['subtract','Paint subtract'],['smooth','Smooth']] as const) {
      const option = make('option','',label); option.value = value; mode.append(option);
    }
    mode.value = this.operation;
    mode.addEventListener('change',() => { this.operation = mode.value as typeof this.operation; this.options.onViewChange(false); });
    modeLabel.append(mode); section.append(modeLabel);
    const grid = make('div','edit-grid');
    for (const [id,label,value,min,max] of [
      ['weight-radius','Brush radius',this.radius,MIN_WEIGHT_BRUSH_RADIUS,MAX_WEIGHT_BRUSH_RADIUS],
      ['weight-strength','Strength (%)',this.strength*100,0,100],
    ] as const) {
      const wrapper = make('label','edit-field',label),input = make('input'); input.type = 'number'; input.id = id;
      input.min = id === 'weight-radius' ? '0' : String(min); input.max = String(max); input.value = String(value); input.disabled = !editable;
      input.step = id === 'weight-radius' ? String(10**Math.min(1,Math.floor(Math.log10(value))-1)) : '1';
      // Live on input (typing or drag-scrubbing) so the brush circle follows; report errors on commit only.
      const update = (report:boolean) => {
        const next = Number(input.value);
        if (!input.value.trim() || !Number.isFinite(next) || next < min || next > max) {
          input.setAttribute('aria-invalid','true'); if (report) this.options.onError(new Error(`${label} must be between ${min} and ${max}`)); return;
        }
        input.removeAttribute('aria-invalid');
        if (id === 'weight-radius') this.chosenRadius = next; else this.strength = next/100;
        this.options.onViewChange(false);
      };
      input.addEventListener('input',() => update(false));
      input.addEventListener('change',() => update(true));
      wrapper.append(input); grid.append(wrapper);
    }
    const smoothLabel = make('label','weight-check'),smooth = make('input');
    smooth.type = 'checkbox'; smooth.id = 'weight-auto-smooth'; smooth.checked = this.autoSmooth; smooth.disabled = !editable;
    smooth.addEventListener('change',() => { this.autoSmooth = smooth.checked; this.options.onViewChange(false); });
    smoothLabel.append(smooth,' Auto-smooth painted weights');
    section.append(grid,smoothLabel);
    if (!pose) section.append(make('p','selection-note',this.preview ? 'Apply or cancel the automatic preview before correcting weights.'
      : !editable ? 'Choose a bone and show/unlock unclipped artwork before correcting weights.'
        : 'Edits save immediately (Undo reverts them); colors show the selected bone only, and outlined vertices are hand-corrected for some bone. Click a bone to switch bones (in Paint, only a drag paints). Click vertices; Shift / Ctrl / Cmd adds or removes. Paint affects the mesh under the brush within the radius, not just selected vertices. Strokes dab along their path, so going over an area again strengthens it; Escape cancels.'));
    section.append(make('p','selection-note','Other influences scale proportionally; edits retain at most four normalized weights. Smoothing averages neighboring vertices on the same contour. Removing the last influence falls back to another bone when available.'));
    return container;
  }
}
