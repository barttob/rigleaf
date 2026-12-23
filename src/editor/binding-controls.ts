import type { ArtworkDocument, WeightedBindReport } from './document.ts';
import { MIN_WEIGHTED_SPACING, MAX_WEIGHTED_SPACING } from '../rig/weighted.ts';
import type { SceneNode } from '../scene/types.ts';

export interface BindingControlsOptions {
  readonly getDocument: () => ArtworkDocument | null;
  readonly onCommand: (label:string|(()=>string),command:(document:ArtworkDocument)=>boolean) => void;
}
function make<K extends keyof HTMLElementTagNameMap>(tag:K,className='',text?:string):HTMLElementTagNameMap[K] {
  const element = document.createElement(tag); element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function layers(count:number):string { return count+(count === 1 ? ' layer' : ' layers'); }
function describeBind({bound,attached,skipped}:WeightedBindReport):string {
  const named = skipped.slice(0,2).join(', ')+(skipped.length > 2 ? ' and '+(skipped.length-2)+' more' : '');
  return layers(bound)+' can now bend.'
    +(attached ? ' Kept '+layers(attached)+' already attached to bones.' : '')
    +(skipped.length ? ' Left out '+named+': clipped, dashed or unsupported artwork cannot bend.' : '');
}

/** Explicit Setup commands; dropdowns are never inferred from untrusted SVG references. */
export class BindingControls {
  private readonly options: BindingControlsOptions;
  private lastBone: string | null = null;
  private document: ArtworkDocument | null = null;
  constructor(options:BindingControlsOptions) { this.options = options; }

  inspector():HTMLElement|null {
    const model = this.options.getDocument();
    if (model !== this.document) { this.document = model; this.lastBone = null; }
    if (!model || !model.selection.length) return null;
    const selected = new Set(model.selection);
    const roots = model.selection.filter(id => {
      let parent = model.parentId(id);
      while (parent) { if (selected.has(parent)) return false; parent = model.parentId(parent); }
      return true;
    });
    const direct = roots.map(id => model.bindings.get(id));
    const directCount = direct.filter(binding => binding !== undefined).length;
    const common = direct.length && direct.every(binding => binding !== undefined && binding.boneId === direct[0]?.boneId)
      ? direct[0]!.boneId : null;
    const editable = model.mode === 'setup' && model.canEditSelection();
    const container = make('section','inspector-section binding-section');
    container.append(make('h3','','Attach to a bone'));
    const status = make('p','selection-note'); status.id = 'binding-status';
    if (roots.length === 1) {
      const own = direct[0];
      if (own) status.textContent = 'Bound to '+model.rig.bones.find(bone => bone.id === own.boneId)!.name+'.';
      else {
        let parent = model.parentId(roots[0]!);
        while (parent && !model.bindings.has(parent)) parent = model.parentId(parent);
        const inherited = parent ? model.bindings.get(parent)! : null;
        status.textContent = inherited ? 'Follows '+model.nodes.get(parent!)!.name+' → '+model.rig.bones.find(bone => bone.id === inherited.boneId)!.name+'. Select the bound ancestor to detach it.' : 'Not bound to a bone.';
      }
    } else status.textContent = common ? roots.length+' selected roots bound to '+model.rig.bones.find(bone => bone.id === common)!.name+'.'
      : directCount+' direct attachments in '+roots.length+' selected roots. Inherited attachments remain on their ancestors.';
    container.append(status);
    const label = make('label','edit-field','Bone'),bone = make('select');
    bone.id = 'binding-bone'; bone.setAttribute('aria-label','Binding bone');
    const placeholder = make('option','',model.rig.bones.length ? 'Choose a bone' : 'Draw a skeleton first'); placeholder.value = ''; bone.append(placeholder);
    for (const definition of model.rig.bones) {
      const option = make('option','',definition.name); option.value = definition.id; bone.append(option);
    }
    const remembered = model.rig.bones.some(definition => definition.id === this.lastBone) ? this.lastBone : null;
    bone.value = common ?? remembered ?? '';
    bone.disabled = !editable || !model.rig.bones.length;
    label.append(bone); container.append(label);
    const actions = make('div','binding-actions');
    const bind = make('button','quiet-button','Bind rigidly'); bind.type = 'button'; bind.id = 'bind-rigid';
    const detach = make('button','quiet-button','Detach'); detach.type = 'button'; detach.id = 'unbind-rigid';
    detach.title = 'Detach direct bindings without moving Setup artwork';
    detach.disabled = !editable || directCount === 0;
    const update = () => {
      const unchanged = common !== null && common === bone.value;
      bind.disabled = !editable || !bone.value || unchanged;
      bind.title = unchanged ? 'Already bound to this bone; choose another to rebind' : 'Attach or change target without moving Setup artwork';
    };
    bone.addEventListener('change',() => { this.lastBone = bone.value || null; update(); });
    bind.addEventListener('click',() => {
      if (bind.disabled) return;
      this.lastBone = bone.value;
      this.options.onCommand('Rigid attachment updated.',document => document.bindRigid(bone.value));
    });
    detach.addEventListener('click',() => {
      if (!detach.disabled) this.options.onCommand('Artwork detached in place.',document => document.unbindRigid());
    });
    actions.append(bind,detach); container.append(actions); update();
    const hint = roots.includes(model.scene.root.id) ? 'Artboards define the canvas. Select artwork or a group to attach.'
      : model.mode === 'pose' ? 'Switch to Setup to bind, change bone, or detach.'
      : !editable ? 'Show and unlock the selection (including locked descendants) before binding.'
      : !model.rig.bones.length ? 'Draw bones in Setup, then choose a target bone here.'
      : 'The piece follows one bone without bending.';
    container.append(make('p','selection-note',hint));
    const weighted = make('section','weighted-section');
    if (!model.rig.bones.length) return container;
    weighted.append(make('h3','','Flexible binding'));
    const leaves: string[] = [];
    const collect = (node: SceneNode): void => {
      if (node.kind === 'group') node.children.forEach(collect);
      else leaves.push(node.id);
    };
    for (const id of roots) collect(model.nodes.get(id)!);
    const bound = leaves.map(id => model.weightedBindings.get(id)).filter(value => value !== undefined);
    const note = make('p','selection-note'); note.id = 'weighted-status';
    const vertexCount = bound.reduce((sum,binding) => sum + binding.parts.reduce((count,part) =>
      count + part.contours.reduce((total,ring) => total + ring.length,0),0),0);
    note.textContent = bound.length ? `${bound.length} weighted path${bound.length === 1 ? '' : 's'} · ${vertexCount} points.` : 'No weighted geometry on this selection.';
    weighted.append(note);
    const densityLabel = make('label','edit-field','Deformation detail · smaller adds points'),density = make('input');
    density.type = 'number'; density.id = 'weighted-spacing'; density.min = String(MIN_WEIGHTED_SPACING);
    density.max = String(MAX_WEIGHTED_SPACING); density.step = 'any';
    density.value = bound[0] ? String(bound[0].spacing) : ''; density.placeholder = 'Auto';
    density.title = 'Leave empty to suit the thickness of each shape';
    density.disabled = !editable; densityLabel.append(density); weighted.append(densityLabel);
    const weightedActions = make('div','binding-actions');
    const auto = make('button','quiet-button',bound.length ? 'Resample & replace weights' : 'Bind with weights');
    auto.type = 'button'; auto.id = 'bind-weighted'; auto.disabled = !editable || !model.rig.bones.length;
    auto.title = bound.length ? 'Explicitly replace fixed samples and ALL manual corrections. To keep samples, use Automatic weighting previews instead.' : 'Bind supported contours using balanced automatic weights';
    const detachWeighted = make('button','quiet-button','Detach weights');
    detachWeighted.type = 'button'; detachWeighted.id = 'unbind-weighted';
    detachWeighted.disabled = !editable || !bound.length;
    auto.addEventListener('click',() => {
      if (auto.disabled) return;
      const report: WeightedBindReport = {bound:0,attached:0,skipped:[]};
      this.options.onCommand(() => describeBind(report),document => document.bindWeighted(density.value.trim() ? Number(density.value) : undefined,report));
    });
    detachWeighted.addEventListener('click',() => {
      if (!detachWeighted.disabled) this.options.onCommand('Weighted geometry detached.',document => document.unbindWeighted());
    });
    weightedActions.append(auto,detachWeighted); weighted.append(weightedActions);
    weighted.append(make('p','selection-note',bound.length ? 'Resampling replaces all hand-painted weights. Use Automatic weighting to preview changes first.' : 'The shape bends as you move the bones. Dashed lines and clipped shapes cannot bend.'));
    if (bound.length) {
      const list = make('fieldset','bone-list'); list.id = 'weighted-bones'; list.disabled = !editable;
      list.append(make('legend','','Bones that bend it'));
      const usage = model.rig.bones.map(definition => ({definition,uses:bound.filter(binding => !binding.automatic || binding.automatic.bones.some(item => item.boneId === definition.id)).length}));
      // Bones in use come first, so a long skeleton never hides them below the fold.
      for (const {definition,uses} of [...usage.filter(item => item.uses),...usage.filter(item => !item.uses)]) {
        const row = make('label','weight-check'),check = make('input');
        check.type = 'checkbox'; check.value = definition.id; check.checked = uses === bound.length; check.indeterminate = uses > 0 && uses < bound.length;
        check.addEventListener('change',() => {
          const enabled = check.checked;
          this.options.onCommand(enabled ? definition.name+' now bends this artwork.' : definition.name+' no longer bends this artwork.',
            model => model.setWeightedBone(definition.id,enabled));
          if (check.isConnected) { check.checked = !enabled; return; } // Rejected: the last bone stays.
          // The inspector was rebuilt and the bone may have moved in the list; keep it focused and in view.
          [...document.querySelectorAll<HTMLInputElement>('#weighted-bones input')].find(input => input.value === definition.id)?.focus();
        });
        row.append(check,definition.name); list.append(row);
      }
      weighted.append(list);
      const suggest = make('button','quiet-button','Use suggested bones'); suggest.type = 'button'; suggest.id = 'weighted-suggest'; suggest.disabled = !editable;
      suggest.title = 'Use only the bones of the limb each layer follows. Hand-painted weights stay.';
      suggest.addEventListener('click',() => this.options.onCommand('Suggested bones applied.',document => document.setWeightedBone(null)));
      weighted.append(suggest);
    }
    for (const warning of new Set(bound.flatMap(binding => binding.warnings))) weighted.append(make('p','geometry-warning',warning));
    container.append(weighted);
    return container;
  }
}
